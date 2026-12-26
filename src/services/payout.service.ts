import { createLogger } from "../config/logger.js";
import type { PaymentMethod } from "../models/paymentMethod.model.js";
import {
  payoutModel,
  type NewPayout,
  type Payout,
  type PayoutDestination,
  type PayoutSending,
} from "../models/payout.model.js";
import { settingModel } from "../models/setting.model.js";
import type { User } from "../models/user.model.js";
import { AppError } from "../utils/AppError.js";
import { newReference } from "../utils/code.js";
import { maskedDetails } from "../utils/paymentDetails.js";
import { CURRENCY, roundMoney, toPesewas } from "../utils/money.js";
import { sendPayoutEmail } from "./email.service.js";
import { notifyPayoutResult } from "./notificationEvents.service.js";
import {
  activePaymentProvider,
  findPaymentProvider,
  type TransferCheck,
} from "./payment.service.js";

const logger = createLogger("app");

// Sending takes seconds; anything older without a result is looked up by the sweep.
const RECHECK_AFTER_MS = 5 * 60_000;
// A gateway may not know a transfer yet just after we started it. Still unknown a day later, it was never started.
const NEVER_STARTED_AFTER_MS = 24 * 3_600_000;
const FAILED_NOTE = "The payment couldn't be completed, so the money is back in your wallet.";

export interface PayoutOutcome {
  payout: Payout;
  // Whether this call is the one that settled it.
  changed: boolean;
}

// What a payout looks like to the person it belongs to. Which admin decided and the gateway's words stay internal.
export function payoutView(payout: Payout) {
  return {
    id: payout.id,
    userId: payout.userId,
    paymentMethodId: payout.paymentMethodId,
    destination: payout.destination && {
      type: payout.destination.type,
      displayName: payout.destination.displayName,
      details: maskedDetails(payout.destination.type, payout.destination.details),
    },
    amount: payout.amount,
    fee: payout.fee,
    netAmount: roundMoney(payout.amount - payout.fee),
    status: payout.status,
    transactionId: payout.transactionId,
    decidedAt: payout.decidedAt,
    note: payout.note,
    createdAt: payout.createdAt,
    updatedAt: payout.updatedAt,
  };
}

export function staffPayoutView(payout: Payout) {
  return {
    ...payoutView(payout),
    payoutMethodId: payout.payoutMethodId,
    decidedBy: payout.decidedBy,
    provider: payout.provider,
    providerReference: payout.providerReference,
    failureReason: payout.failureReason,
  };
}

// The number the person signs in with, proven by a code: money can go there without staff checking it first.
export function isOwnNumber(method: PaymentMethod, user: User): boolean {
  return (
    method.type === "mobile_money" &&
    user.isPhoneVerified &&
    !!user.phoneCountryCode &&
    !!user.phoneNumber &&
    method.metadata.phoneNumber === `${user.phoneCountryCode}${user.phoneNumber}`
  );
}

// A gateway can only pay Ghana numbers.
export function isPayable({ type, metadata }: Pick<PaymentMethod, "type" | "metadata">): boolean {
  if (type === "card") return false;
  return type === "bank_account" || /^\+233\d{9}$/.test(String(metadata.phoneNumber));
}

function destinationOf(method: PaymentMethod, user: User): PayoutDestination {
  if (method.type === "card") throw new Error(`Payment method ${method.id} is a card`);
  if (!isPayable(method)) {
    throw AppError.conflict("Money can only be sent to a Ghana mobile money number");
  }
  return {
    type: method.type,
    displayName: method.displayName,
    name: String(method.metadata.accountName ?? user.fullName ?? "Nframa user"),
    details: method.metadata,
  };
}

// What staff set in Settings for taking money out.
export async function getWithdrawalTerms() {
  const terms = await settingModel.getValues([
    "wallet.minWithdrawal",
    "wallet.autoWithdrawalLimit",
    "wallet.mobileMoneyWithdrawalFee",
    "wallet.bankWithdrawalFee",
  ]);
  return {
    minimumAmount: terms["wallet.minWithdrawal"],
    automaticLimit: terms["wallet.autoWithdrawalLimit"],
    fees: {
      mobileMoney: terms["wallet.mobileMoneyWithdrawalFee"],
      bankAccount: terms["wallet.bankWithdrawalFee"],
    },
  };
}

export type WithdrawalTerms = Awaited<ReturnType<typeof getWithdrawalTerms>>;

export function withdrawalFee(type: PayoutDestination["type"], { fees }: WithdrawalTerms): number {
  return type === "mobile_money" ? fees.mobileMoney : fees.bankAccount;
}

// Throws 503 when no gateway is set up, so callers refuse before any money moves.
function newSending(): PayoutSending {
  return {
    provider: activePaymentProvider().name,
    providerReference: newReference("nfp"),
  };
}

function providerOf(payout: Payout) {
  const provider = findPaymentProvider(payout.provider);
  if (!provider)
    throw new Error(`Payout ${payout.id} has an unknown provider "${payout.provider}"`);
  return provider;
}

// Asks for a payout and, when it's within the automatic limit, sends it straight away. The person pays the fee: it
// comes out of the amount.
export async function requestPayout({
  user,
  method,
  amount,
  payoutMethodId,
}: Pick<NewPayout, "amount" | "payoutMethodId"> & {
  user: User;
  method: PaymentMethod;
}): Promise<Payout> {
  const destination = destinationOf(method, user);
  const terms = await getWithdrawalTerms();
  if (amount < terms.minimumAmount) {
    throw AppError.badRequest(`Amount must be at least ${CURRENCY} ${terms.minimumAmount}`);
  }
  const fee = withdrawalFee(destination.type, terms);
  if (amount <= fee) {
    throw AppError.badRequest(`Amount must be more than the ${CURRENCY} ${fee} fee`);
  }

  const limit = terms.automaticLimit;
  const payout = await payoutModel.request({
    amount,
    fee,
    payoutMethodId,
    userId: user.id,
    paymentMethodId: method.id,
    destination,
    auto: amount <= limit ? { limit, sending: newSending() } : undefined,
  });
  return payout.status === "approved" ? (await send(payout)).payout : payout;
}

export async function approvePayout(id: string, adminId: string): Promise<Payout | undefined> {
  const payout = await payoutModel.approve(id, adminId, newSending());
  return payout && (await send(payout)).payout;
}

export async function rejectPayout(id: string, adminId: string, note: string) {
  const payout = await payoutModel.reject(id, adminId, note);
  if (payout) announce(payout);
  return payout;
}

// Hands an approved payout to its gateway, once: a payout is never sent twice. When the answer doesn't say what
// happened (a timeout, a gateway error), the money may be on its way, so it stays approved until the webhook or the
// sweep finds out. Never throws: the payout is saved either way.
async function send(payout: Payout): Promise<PayoutOutcome> {
  try {
    const { name, details } = payout.destination!;
    const check = await providerOf(payout).startTransfer({
      reference: payout.providerReference!,
      amountPesewas: toPesewas(payout.amount - payout.fee),
      recipient: { type: payout.destination!.type, name, details },
      reason: "Nframa wallet withdrawal",
    });
    return await settle(payout, check);
  } catch (err) {
    logger.warn({ err, payoutId: payout.id }, "Payout sent with no clear answer: checking later");
    return { payout, changed: false };
  }
}

// Asks the gateway how a payout went and settles it. Never trusts a webhook's own status. Safe to call any number of
// times.
export async function checkPayout(payout: Payout): Promise<PayoutOutcome> {
  const provider = providerOf(payout);
  const check = await provider.checkTransfer(payout.providerReference!).catch((err: unknown) => {
    throw Object.assign(
      AppError.badGateway(`Couldn't check the payout with ${provider.label}, try again`),
      { cause: err },
    );
  });
  return settle(payout, check);
}

async function settle(payout: Payout, check: TransferCheck): Promise<PayoutOutcome> {
  const neverStarted =
    check.status === "notFound" &&
    payout.status === "approved" &&
    Date.now() - payout.decidedAt!.getTime() > NEVER_STARTED_AFTER_MS;

  if (check.status !== "success" && check.status !== "failed" && !neverStarted) {
    return { payout, changed: false };
  }

  const outcome = await payoutModel.settle(
    payout.id,
    check.status === "success"
      ? { status: "paid" }
      : {
          status: "failed",
          note: FAILED_NOTE,
          failureReason: check.reason ?? `The gateway reported the transfer as ${check.status}`,
        },
  );
  if (outcome.changed) {
    if (outcome.payout.status === "failed") {
      const { id, failureReason } = outcome.payout;
      logger.warn({ payoutId: id, failureReason }, "Payout failed: money returned to the wallet");
    }
    announce(outcome.payout);
  }
  return outcome;
}

function announce(payout: Payout): void {
  void notifyPayoutResult(payout.userId, payout);
  void sendPayoutEmail(payout.userId, payout);
}

// Finds out what became of payouts whose webhook never came. One failing check doesn't stop the rest.
export async function recheckPayouts(): Promise<void> {
  for (const payout of await payoutModel.listUnsettled(new Date(Date.now() - RECHECK_AFTER_MS))) {
    try {
      await checkPayout(payout);
    } catch (err) {
      logger.warn({ err, payoutId: payout.id }, "Couldn't check a payout");
    }
  }
}
