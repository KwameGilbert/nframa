import { findBank } from "../config/banks.js";
import { constants } from "../config/constants/index.js";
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
import { isGhanaNumber, maskedDetails } from "../utils/paymentDetails.js";
import { roundMoney, toPesewas } from "../utils/money.js";
import { sendPayoutEmail } from "./email.service.js";
import { notifyPayoutResult } from "./notificationEvents.service.js";
import {
  activePaymentProvider,
  canPayBank,
  findPaymentProvider,
  type TransferCheck,
} from "./payment.service.js";

const logger = createLogger("app");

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

// Why the gateway in use can't send money to this account; undefined when it can.
export function whyNotPayable({
  type,
  metadata,
}: Pick<PaymentMethod, "type" | "metadata">): string | undefined {
  if (type === "card") return "Money can't be sent to a card";
  if (type === "bank_account") {
    if (!findBank(metadata)) {
      return "We don't know this account's bank. Remove it and save it again";
    }
    return canPayBank(metadata) ? undefined : "Money can't be sent to this bank right now";
  }
  return isGhanaNumber(metadata.phoneNumber)
    ? undefined
    : "Money can only be sent to a Ghana mobile money number";
}

function destinationOf(method: PaymentMethod, user: User): PayoutDestination {
  if (method.type === "card") throw new Error(`Payment method ${method.id} is a card`);
  const refusal = whyNotPayable(method);
  if (refusal) throw AppError.conflict(refusal);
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
    throw AppError.badRequest(
      `Amount must be at least ${constants.payments.CURRENCY} ${terms.minimumAmount}`,
    );
  }
  const fee = withdrawalFee(destination.type, terms);
  if (amount <= fee) {
    throw AppError.badRequest(
      `Amount must be more than the ${constants.payments.CURRENCY} ${fee} fee`,
    );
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
// checkSentWithdrawals job finds out. Never throws: the payout is saved either way.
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
  return settle(payout, await askGateway(payout));
}

function askGateway(payout: Payout): Promise<TransferCheck> {
  const provider = providerOf(payout);
  return provider.checkTransfer(payout.providerReference!).catch((err: unknown) => {
    throw Object.assign(
      AppError.badGateway(`Couldn't check the payout with ${provider.label}, try again`),
      { cause: err },
    );
  });
}

// For staff who looked a payout up at the gateway and didn't find it: gives the money back. Only after a day, and only
// when the gateway, asked once more, still can't say what became of it.
export async function markPayoutNotSent(payout: Payout, reason: string): Promise<PayoutOutcome> {
  if (payout.status !== "approved") {
    throw AppError.conflict("Only a payout that is being sent can be marked as not sent");
  }
  if (!isDayOld(payout)) {
    throw AppError.conflict("Wait until 24 hours after it was sent: it may still arrive");
  }
  const check = await askGateway(payout);
  if (check.status === "pending") {
    throw AppError.conflict(`${providerOf(payout).label} is still working on this payout`);
  }
  const outcome = await settle(payout, check);
  return outcome.payout.status === "approved"
    ? record(payout, `Marked as not sent by staff: ${reason}`, { neverSent: true })
    : outcome;
}

const isDayOld = ({ decidedAt }: Payout) =>
  Date.now() - decidedAt!.getTime() > constants.payments.PAYOUT_NEVER_STARTED_AFTER_MS;

async function settle(payout: Payout, check: TransferCheck): Promise<PayoutOutcome> {
  if (check.status === "success") return record(payout, null);
  if (check.status === "failed") {
    return record(payout, check.reason ?? "The gateway reported the transfer as failed");
  }
  return check.status === "notFound" && payout.status === "approved" && isDayOld(payout)
    ? record(payout, "The gateway never got the transfer", { neverSent: true })
    : { payout, changed: false };
}

// Records that a payout was paid, or why it failed, and tells its owner. neverSent: a conclusion rather than the
// gateway's word, so it must not undo a payout that turned out paid in the meantime.
async function record(
  { id }: Payout,
  failureReason: string | null,
  { neverSent = false } = {},
): Promise<PayoutOutcome> {
  const outcome = await payoutModel.settle(
    id,
    failureReason === null
      ? { status: "paid" }
      : { status: "failed", note: FAILED_NOTE, failureReason },
    { evenIfPaid: !neverSent },
  );
  if (failureReason === null && outcome.payout.status === "failed") {
    logger.error({ payoutId: id }, "A payout was paid after its money went back to the wallet");
  }
  if (outcome.changed) {
    if (outcome.payout.status === "failed") {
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
