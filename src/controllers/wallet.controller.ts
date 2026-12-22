import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { transactionModel, type Transaction } from "../models/transaction.model.js";
import { walletModel } from "../models/wallet.model.js";
import { settingModel } from "../models/setting.model.js";
import { userModel } from "../models/user.model.js";
import { activePaymentProvider, findPaymentProvider } from "../services/payment.service.js";
import { confirmTopUp, type TopUpOutcome } from "../services/wallet.service.js";
import { logActivity } from "../services/activityLog.service.js";
import { notifyWallet } from "../services/notificationEvents.service.js";
import { AppError } from "../utils/AppError.js";
import { CURRENCY, toPesewas } from "../utils/money.js";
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
      description: `Wallet topped up with ${after.currency} ${after.amount.toFixed(2)}`,
    });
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

export async function getWallet(req: Request, res: Response) {
  const wallet = await walletModel.getWallet(callerId(req));
  sendSuccess(res, "Wallet retrieved successfully", { ...wallet, currency: CURRENCY });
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
    throw AppError.badRequest(`Amount must be at least ${CURRENCY} ${limits["wallet.minTopUp"]}`);
  }
  if (amount > limits["wallet.maxTopUp"]) {
    throw AppError.badRequest(`Amount must be at most ${CURRENCY} ${limits["wallet.maxTopUp"]}`);
  }

  const reference = `NF-${randomBytes(12).toString("hex")}`;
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

  const outcome = await confirmTopUp(topUp);

  sendSuccess(res, "Top-up retrieved successfully", outcome.transaction);

  logOutcome(req, topUp, outcome);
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

  const reference = provider.readWebhook(req);
  const topUp = reference ? await transactionModel.findByReference(reference) : undefined;

  // One gateway can't settle another's payment.
  if (topUp?.type === "topup" && topUp.provider === providerName) {
    const outcome = await confirmTopUp(topUp);
    sendSuccess(res, "Webhook handled");
    logOutcome(req, topUp, outcome);
    return;
  }

  sendSuccess(res, "Webhook ignored");
}
