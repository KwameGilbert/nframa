import { paidTripIds, transactionModel, type Transaction } from "../models/transaction.model.js";
import { walletModel } from "../models/wallet.model.js";
import { findPaymentProvider } from "./payment.service.js";
import { toPesewas } from "../utils/money.js";
import { AppError } from "../utils/AppError.js";
import { createLogger } from "../config/logger.js";
import { sendTopUpEmail, sendTopUpFailedEmail } from "./email.service.js";

const logger = createLogger("app");

export interface TopUpOutcome {
  transaction: Transaction;
  credited: boolean;
  // The gateway says the last attempt was declined. The transaction stays pending: a checkout can be retried.
  declined?: boolean;
  // The gateway can't say yet how it went. Not set for a payment the payer never finished.
  unclear?: boolean;
  // Set when this call marked the top-up failed, with why; the caller records it in the audit trail.
  failedNow?: string;
}

// Asks the gateway the top-up was started on (not the active one, which may have changed since) how it went and
// settles it. Never trusts a webhook body's amount: the credit happens only when the gateway itself reports success for exactly the amount and currency recorded. Safe to
// call any number of times, concurrently too — settleTopUp credits at most once.
// Only a reversal or a mismatch fails a top-up. A declined or abandoned payment stays pending: the payer can retry.
export async function confirmTopUp(topUp: Transaction): Promise<TopUpOutcome> {
  const unchanged = { transaction: topUp, credited: false };
  if (topUp.status !== "pending" || !topUp.providerReference) return unchanged;

  const provider = findPaymentProvider(topUp.provider);
  if (!provider) {
    throw Object.assign(AppError.serviceUnavailable("Payments are not configured"), {
      cause: new Error(`Top-up ${topUp.id} has an unknown provider "${topUp.provider}"`),
    });
  }

  const payment = await provider.checkPayment(topUp.providerReference).catch((err: unknown) => {
    if (err instanceof AppError) throw err;
    throw Object.assign(
      AppError.badGateway(`Couldn't check the payment with ${provider.label}, try again`),
      { cause: err },
    );
  });

  if (payment.status === "reversed") {
    return failed(topUp, `${provider.label} reported the payment as reversed`);
  }
  if (payment.status === "declined") return { ...unchanged, declined: true };
  if (payment.status === "pending") return { ...unchanged, unclear: true };
  if (payment.status !== "success") return unchanged;

  const expected = toPesewas(topUp.amount);
  if (payment.amountPesewas !== expected || payment.currency !== topUp.currency) {
    const reason = `${provider.label} reported ${payment.amountPesewas} pesewas ${payment.currency}, expected ${expected} ${topUp.currency}`;
    // Money may have been taken that the wallet doesn't get: needs a person to look at it.
    logger.warn(
      { transactionId: topUp.id, userId: topUp.userId, reason },
      "Top-up amount mismatch",
    );
    return failed(topUp, reason);
  }

  const settled = await walletModel.settleTopUp(topUp.providerReference);
  // Only the call that credited it sends the receipt, so repeated or simultaneous deliveries send one. A payment for
  // trips isn't a top-up to the rider: tripPayment.service tells them what became of it.
  if (settled?.credited && paidTripIds(settled.transaction).length === 0) {
    void sendTopUpEmail(
      topUp.userId as string,
      settled.transaction.amount,
      settled.transaction.currency,
    );
  }
  return settled ?? unchanged;
}

async function failed(topUp: Transaction, reason: string): Promise<TopUpOutcome> {
  const marked = await transactionModel.markFailed(topUp.id, reason);
  if (marked) {
    void sendTopUpFailedEmail(topUp.userId as string, topUp.amount, topUp.currency);
    return { transaction: marked, credited: false, failedNow: reason };
  }
  // Settled or failed meanwhile by another call: report what it is now.
  return { transaction: (await transactionModel.findById(topUp.id)) ?? topUp, credited: false };
}
