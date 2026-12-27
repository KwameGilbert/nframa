import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import { tripModel } from "../models/trip.model.js";
import { paidTripIds, transactionModel, type Transaction } from "../models/transaction.model.js";
import { walletModel } from "../models/wallet.model.js";
import { settingModel } from "../models/setting.model.js";
import { payoutModel, type Payout } from "../models/payout.model.js";
import { userModel } from "../models/user.model.js";
import {
  findPaymentProvider,
  phoneToPrompt,
  providerForPaying,
} from "../services/payment.service.js";
import {
  checkPayout,
  getWithdrawalTerms,
  staffPayoutView,
  type PayoutOutcome,
} from "../services/payout.service.js";
import { settlePayment, type PaymentOutcome } from "../services/tripPayment.service.js";
import type { TopUpOutcome } from "../services/wallet.service.js";
import { sendTopUpEmail } from "../services/email.service.js";
import { announcePaidTrips } from "./trip.controller.js";
import { logActivity, type ActivitySource } from "../services/activityLog.service.js";
import { notifyMoneyDesk, notifyWallet } from "../services/notificationEvents.service.js";
import { createLogger } from "../config/logger.js";
import { stuckMoneyCheckModel } from "../models/stuckMoneyCheck.model.js";
import { AppError } from "../utils/AppError.js";
import { newReference } from "../utils/code.js";
import { toPesewas } from "../utils/money.js";
import { runEach } from "../utils/runEach.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type { ListTransactionsQuery, TopUpInput } from "../schemas/wallet.schema.js";

const logger = createLogger("app");

const WALLET_ACTIVITY = { module: "wallets", targetType: "transaction" } as const;

function callerId(req: Request) {
  if (!req.auth) {
    throw AppError.unauthorized();
  }
  return req.auth.id;
}

// Records what confirming a top-up did, if anything. actorId is the wallet owner: the webhook and the
// background jobs have no signed-in user, but the money is theirs. A webhook's payment details (card, customer) are left out, under
// whichever casing the gateway sends them.
function logOutcome(source: ActivitySource, before: Transaction, outcome: TopUpOutcome) {
  const { transaction: after, credited, failedNow } = outcome;
  // A payment for trips: the rider hears about the trips (settleAndAnnounce), not about a top-up.
  const forTrips = paidTripIds(after).length > 0;
  const activity = {
    ...WALLET_ACTIVITY,
    targetId: after.id,
    actorId: after.userId,
    before,
    after,
    redact: ["data", "Data"],
  };
  if (credited) {
    logActivity(source, {
      ...activity,
      action: "wallet.topup_settled",
      description: forTrips
        ? `Paid ${after.currency} ${after.amount.toFixed(2)} for trips`
        : `Wallet topped up with ${after.currency} ${after.amount.toFixed(2)}`,
    });
    if (forTrips) return;
    void notifyWallet(after.userId as string, "topUp", {
      id: after.id,
      amount: after.amount,
      currency: after.currency,
    });
  } else if (failedNow) {
    logActivity(source, {
      ...activity,
      action: "wallet.topup_failed",
      description: `A ${after.currency} ${after.amount.toFixed(2)} wallet top-up failed`,
      error: failedNow,
    });
    void notifyWallet(after.userId as string, "topUpFailed", {
      id: after.id,
      amount: after.amount,
      currency: after.currency,
    });
  }
}

// Records what a gateway's word on a payout changed, if anything, against its owner.
function logPayoutOutcome(
  source: ActivitySource,
  before: Payout,
  { payout, changed }: PayoutOutcome,
) {
  if (!changed) return;
  logActivity(source, {
    module: "payouts",
    targetType: "payout",
    action: `payout.${payout.status}`,
    description: `A payout of ${constants.payments.CURRENCY} ${payout.amount.toFixed(2)} ${payout.status === "paid" ? "was sent" : "failed"}`,
    targetId: payout.id,
    actorId: payout.userId,
    before: staffPayoutView(before),
    after: staffPayoutView(payout),
    redact: ["data", "Data"],
  });
}

// Settles a payment, answers with respond, then tells and records what came of it: the top-up, or the trips it paid for.
export async function settleAndAnnounce(
  source: ActivitySource,
  payment: Transaction,
  respond: (outcome: PaymentOutcome) => void | Promise<void> = () => {},
): Promise<PaymentOutcome> {
  const outcome = await settlePayment(payment);
  if (!outcome.error) await respond(outcome);

  logOutcome(source, payment, outcome);
  if (outcome.keptInWallet > 0) {
    const { id, userId, currency } = outcome.transaction;
    const amount = outcome.keptInWallet;
    void notifyWallet(userId as string, "topUp", { id, amount, currency });
    void sendTopUpEmail(userId as string, amount, currency);
  }
  await announcePaidTrips(source, outcome);
  // Only now: the trips that did go through are announced, and the gateway or the app tries again for the rest.
  if (outcome.error) throw outcome.error;
  return outcome;
}

export async function getWallet(req: Request, res: Response) {
  // An unanswered paid request gives its money back once it expires: do that before showing the balance.
  await tripModel.expireStale({ riderUserId: callerId(req) });
  const [wallet, topUp, withdrawal] = await Promise.all([
    walletModel.getWallet(callerId(req)),
    settingModel.getValues(["wallet.minTopUp", "wallet.maxTopUp"]),
    getWithdrawalTerms(),
  ]);
  sendSuccess(res, "Wallet retrieved successfully", {
    ...wallet,
    currency: constants.payments.CURRENCY,
    topUp: { minimumAmount: topUp["wallet.minTopUp"], maximumAmount: topUp["wallet.maxTopUp"] },
    withdrawal,
  });
}

export async function listTransactions(req: Request, res: Response) {
  const query = req.validated.query as ListTransactionsQuery;
  const { items, total } = await transactionModel.listForUser(callerId(req), query);

  sendSuccess(res, "Transactions retrieved successfully", {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      totalItems: total,
      totalPages: Math.ceil(total / query.limit),
    },
  });
}

export async function startTopUp(req: Request, res: Response) {
  const userId = callerId(req);
  const { amount, method, paymentMethodId } = req.validated.body as TopUpInput;

  const { name: providerName, provider } = providerForPaying(method);
  const limits = await settingModel.getValues(["wallet.minTopUp", "wallet.maxTopUp"]);
  if (limits["wallet.minTopUp"] > limits["wallet.maxTopUp"]) {
    throw AppError.serviceUnavailable("Top-up limits are misconfigured");
  }
  if (amount < limits["wallet.minTopUp"]) {
    throw AppError.badRequest(
      `Amount must be at least ${constants.payments.CURRENCY} ${limits["wallet.minTopUp"]}`,
    );
  }
  if (amount > limits["wallet.maxTopUp"]) {
    throw AppError.badRequest(
      `Amount must be at most ${constants.payments.CURRENCY} ${limits["wallet.maxTopUp"]}`,
    );
  }

  const user = await userModel.findById(userId);
  if (!user) throw AppError.unauthorized();
  const phone = await phoneToPrompt(user, { method, paymentMethodId });

  const reference = newReference("nf");
  const topUp = await transactionModel.createPendingTopUp({
    userId,
    amount,
    provider: providerName,
    providerReference: reference,
  });

  let payment;
  try {
    payment = await provider.startPayment({
      reference,
      amountPesewas: toPesewas(amount),
      payer: { userId, email: user.email },
      metadata: { userId, transactionId: topUp.id },
      method,
      phone,
    });
  } catch (err) {
    const reason = `${provider.label} couldn't start the payment`;
    const failed = await transactionModel.markFailed(topUp.id, reason);
    if (failed) logOutcome(req, topUp, { transaction: failed, credited: false, failedNow: reason });
    throw Object.assign(AppError.badGateway("Couldn't start the payment, try again"), {
      cause: err,
    });
  }

  sendCreated(res, "Top-up started successfully", {
    reference,
    method,
    authorizationUrl: payment.checkoutUrl,
    accessCode: payment.accessCode,
    amount: topUp.amount,
    currency: topUp.currency,
  });

  logActivity(req, {
    ...WALLET_ACTIVITY,
    action: "wallet.topup_initiated",
    description: `Started a ${topUp.currency} ${topUp.amount.toFixed(2)} wallet top-up`,
    targetId: topUp.id,
    after: topUp,
  });
}

// For the app to call after the gateway's redirect, in case the webhook hasn't arrived yet.
export async function verifyTopUp(req: Request, res: Response) {
  const { reference } = req.validated.params as { reference: string };

  const topUp = await transactionModel.findByReference(reference);
  if (!topUp || topUp.type !== "topup" || topUp.userId !== callerId(req)) {
    throw AppError.notFound(`Top-up not found: ${reference}`);
  }

  await settleAndAnnounce(req, topUp, ({ transaction, declined }) => {
    sendSuccess(res, "Top-up retrieved successfully", { ...transaction, declined: !!declined });
  });
}

// Public: the gateway's own check (readWebhook) refuses a forged call before anything else happens. Answers 200 to
// every genuine event it has handled, even one it ignores, or the gateway keeps retrying it. Gateways that aren't
// active still get theirs handled: payments started before a switch settle here.
export async function handlePaymentWebhook(req: Request, res: Response) {
  const { provider: providerName } = req.validated.params as { provider: string };
  const provider = findPaymentProvider(providerName);
  if (!provider) {
    throw AppError.notFound(`Payment provider not found: ${providerName}`);
  }

  // Ours tells what it's for: money coming in or a payout. One gateway can't settle another's.
  const reference = provider.readWebhook(req);
  const [topUp, payout] = reference
    ? await Promise.all([
        transactionModel.findByReference(reference),
        payoutModel.findByReference(reference),
      ])
    : [];

  if (payout?.provider === providerName) {
    const outcome = await checkPayout(payout);
    sendSuccess(res, "Webhook handled");
    logPayoutOutcome(req, payout, outcome);
    return;
  }

  if (topUp?.type === "topup" && topUp.provider === providerName) {
    await settleAndAnnounce(req, topUp, () => {
      sendSuccess(res, "Webhook handled");
    });
    return;
  }

  sendSuccess(res, "Webhook ignored");
}

// --- Background jobs (src/crons). criteria narrows one to a single person's money (tests).

interface MoneyCriteria {
  userId?: string;
}

const ago = (ms: number) => new Date(Date.now() - ms);

// Finds out about payments nobody told us the end of. "Not paid yet" changes nothing: the payer may still finish.
export async function checkPendingPayments(
  job: string,
  { olderThanMs, youngerThanMs }: { olderThanMs: number; youngerThanMs: number },
  criteria: MoneyCriteria = {},
) {
  const payments = await transactionModel.listUnfinishedTopUps(criteria, {
    before: ago(olderThanMs),
    after: ago(youngerThanMs),
  });
  return runEach(payments, constants.payments.GATEWAY_CHECKS_AT_ONCE, async (payment) => {
    const { credited, failedNow, confirmed, cancelled } = await settleAndAnnounce({ job }, payment);
    if (failedNow) return "refused";
    return credited || confirmed.length + cancelled.length > 0 ? "settled" : "";
  });
}

// Finds out what became of withdrawals whose webhook never came.
export async function checkSentPayouts(job: string, criteria: MoneyCriteria = {}) {
  const payouts = await payoutModel.listUnsettled(
    ago(constants.payments.PAYOUT_RECHECK_AFTER_MS),
    criteria,
  );
  return runEach(payouts, constants.payments.GATEWAY_CHECKS_AT_ONCE, async (payout) => {
    const outcome = await checkPayout(payout);
    logPayoutOutcome({ job }, payout, outcome);
    return outcome.changed ? outcome.payout.status : "";
  });
}

// Gives each payment and withdrawal that has been open for days a last check, and tells staff about the ones the
// gateway still can't answer for. A payment the payer simply never finished isn't one of them. Each is handled once.
export async function alertAboutStuckMoney(job: string, criteria: MoneyCriteria = {}) {
  const [payments, payouts] = await Promise.all([
    transactionModel.listUnfinishedTopUps(criteria, {
      before: ago(constants.schedules.PAYMENT_STUCK_AFTER_MS),
      notStuckChecked: true,
    }),
    payoutModel.listUnsettled(ago(constants.payments.PAYOUT_STUCK_AFTER_MS), {
      ...criteria,
      notStuckChecked: true,
    }),
  ]);

  const checkLast = async <T extends { id: string }>(
    kind: "payments" | "withdrawals",
    items: T[],
    isStuck: (item: T) => Promise<boolean>,
  ) => {
    const stuck: string[] = [];
    await runEach(items, constants.payments.GATEWAY_CHECKS_AT_ONCE, async (item) => {
      let unclear: boolean;
      try {
        unclear = await isStuck(item);
      } catch (err) {
        const firstTry = await stuckMoneyCheckModel.markTried(item.id);
        // Perhaps the gateway is down: the next run tries again.
        if (firstTry > ago(constants.payments.LAST_CHECK_RETRY_FOR_MS)) throw err;
        unclear = true;
      }
      if (unclear) stuck.push(item.id);
      else await stuckMoneyCheckModel.markDone(item.id);
      return "";
    });
    if (stuck.length > 0) {
      logger.error({ kind, ids: stuck }, "Money is stuck: check it with the gateway");
      // Told first, marked after: stopping in between repeats the alert rather than losing it.
      await notifyMoneyDesk(kind, stuck.length);
      for (const id of stuck) await stuckMoneyCheckModel.markDone(id);
    }
    return stuck.length;
  };

  return {
    payments: await checkLast(
      "payments",
      payments,
      async (payment) => !!(await settleAndAnnounce({ job }, payment)).unclear,
    ),
    withdrawals: await checkLast("withdrawals", payouts, async (payout) => {
      const outcome = await checkPayout(payout);
      logPayoutOutcome({ job }, payout, outcome);
      return outcome.payout.status === "approved";
    }),
  };
}
