import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import { tripModel } from "../models/trip.model.js";
import { paidTripIds, transactionModel, type Transaction } from "../models/transaction.model.js";
import { walletModel } from "../models/wallet.model.js";
import { settingModel } from "../models/setting.model.js";
import { payoutModel, type Payout } from "../models/payout.model.js";
import { userModel } from "../models/user.model.js";
import { activePaymentProvider, findPaymentProvider } from "../services/payment.service.js";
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
import { logActivity } from "../services/activityLog.service.js";
import { notifyWallet } from "../services/notificationEvents.service.js";
import { AppError } from "../utils/AppError.js";
import { newReference } from "../utils/code.js";
import { toPesewas } from "../utils/money.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type { ListTransactionsQuery, TopUpInput } from "../schemas/wallet.schema.js";

const WALLET_ACTIVITY = { module: "wallets", targetType: "transaction" } as const;

function callerId(req: Request) {
  if (!req.auth) {
    throw AppError.unauthorized();
  }
  return req.auth.id;
}

// Records what confirming a top-up did, if anything. actorId is the wallet owner: the webhook has no
// signed-in user, but the money is theirs. A webhook's payment details (card, customer) are left out, under
// whichever casing the gateway sends them.
function logOutcome(req: Request, before: Transaction, outcome: TopUpOutcome) {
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
    logActivity(req, {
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
    logActivity(req, {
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
function logPayoutOutcome(req: Request, before: Payout, { payout, changed }: PayoutOutcome) {
  if (!changed) return;
  logActivity(req, {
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
  req: Request,
  payment: Transaction,
  respond: (outcome: PaymentOutcome) => void | Promise<void>,
) {
  const outcome = await settlePayment(payment);
  if (!outcome.error) await respond(outcome);

  logOutcome(req, payment, outcome);
  if (outcome.keptInWallet > 0) {
    const { id, userId, currency } = outcome.transaction;
    const amount = outcome.keptInWallet;
    void notifyWallet(userId as string, "topUp", { id, amount, currency });
    void sendTopUpEmail(userId as string, amount, currency);
  }
  await announcePaidTrips(req, outcome);
  // Only now: the trips that did go through are announced, and the gateway or the app tries again for the rest.
  if (outcome.error) throw outcome.error;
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
  const { amount } = req.validated.body as TopUpInput;

  const { name: providerName, provider } = activePaymentProvider();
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

  const reference = newReference("nf");
  const topUp = await transactionModel.createPendingTopUp({
    userId,
    amount,
    provider: providerName,
    providerReference: reference,
  });

  let payment;
  try {
    const user = await userModel.findById(userId);
    payment = await provider.startPayment({
      reference,
      amountPesewas: toPesewas(amount),
      payer: { userId, email: user?.email ?? null },
      metadata: { userId, transactionId: topUp.id },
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

  await settleAndAnnounce(req, topUp, ({ transaction }) => {
    sendSuccess(res, "Top-up retrieved successfully", transaction);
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
