import { constants } from "../config/constants/index.js";
import { driverProfileModel } from "../models/driverProfile.model.js";
import { settingModel } from "../models/setting.model.js";
import { paidTripIds, transactionModel, type Transaction } from "../models/transaction.model.js";
import { tripModel, type Trip } from "../models/trip.model.js";
import { userModel } from "../models/user.model.js";
import type { PayingInput } from "../schemas/payment.schema.js";
import { AppError } from "../utils/AppError.js";
import { newReference } from "../utils/code.js";
import { roundMoney, toPesewas } from "../utils/money.js";
import { phoneToPrompt, providerForPaying, type StartedPayment } from "./payment.service.js";
import { confirmTopUp, type TopUpOutcome } from "./wallet.service.js";

// Paying for trips directly, without topping up first. The payment is a top-up tied to its trips: once the gateway
// confirms it, the money lands in the rider's wallet and is held for them at once, so the rest of a trip's money
// (charge at boarding, release on cancel) works exactly as for a wallet trip, and a refund is simply the money
// staying in the wallet.

// Starts one payment for all the given unpaid trips.
export async function startTripPayment(
  riderUserId: string,
  tripIds: string[],
  paying: PayingInput,
): Promise<{ transaction: Transaction; checkout: StartedPayment }> {
  const { method } = paying;
  const { name, provider } = providerForPaying(method);
  const [expiryMinutes, user] = await Promise.all([
    settingModel.getValue("trips.paymentExpiryMinutes"),
    userModel.findById(riderUserId),
  ]);
  if (!user) throw AppError.unauthorized();
  const phone = await phoneToPrompt(user, paying);

  const trips = await tripModel.startPaying(
    riderUserId,
    tripIds,
    new Date(Date.now() + expiryMinutes * constants.time.MINUTE_MS),
  );
  // Summed in pesewas, so a long list can't drift by a float rounding.
  const amountPesewas = trips.reduce((sum, trip) => sum + toPesewas(trip.totalAmount), 0);
  const reference = newReference("nf");
  const transaction = await transactionModel.createPendingTopUp({
    userId: riderUserId,
    amount: amountPesewas / 100,
    provider: name,
    providerReference: reference,
    metadata: { tripIds },
  });

  try {
    const checkout = await provider.startPayment({
      reference,
      amountPesewas,
      payer: { userId: riderUserId, email: user.email },
      metadata: { userId: riderUserId, transactionId: transaction.id },
      method,
      phone,
    });
    return { transaction, checkout };
  } catch (err) {
    // startPayment throws only when it can't be paid any more.
    await transactionModel.markFailed(
      transaction.id,
      `${provider.label} couldn't start the payment`,
    );
    throw Object.assign(AppError.badGateway("Couldn't start the payment, try again"), {
      cause: err,
    });
  }
}

export interface PaymentOutcome extends TopUpOutcome {
  // The trips this call turned into requests (pending or accepted), and those it had to cancel instead.
  confirmed: Trip[];
  cancelled: Trip[];
  // How much of the money this call credited no trip of this payment could use: it stays in the wallet.
  keptInWallet: number;
  // A trip that couldn't be confirmed because something broke. The others still were, and must be announced: a retry
  // won't return them again.
  error?: unknown;
}

// Settles a payment (confirmTopUp), then confirms the trips it pays for, if any. Safe to call any number of times,
// concurrently too. The trips are confirmed even when an earlier call credited the money but died before getting to
// them, so a redelivered webhook finishes the job.
export async function settlePayment(payment: Transaction): Promise<PaymentOutcome> {
  const settled = await confirmTopUp(payment);
  const outcome: PaymentOutcome = { ...settled, confirmed: [], cancelled: [], keptInWallet: 0 };
  const { transaction } = settled;
  const tripIds = paidTripIds(transaction);
  if (transaction.status !== "success" || tripIds.length === 0) return outcome;

  for (const id of tripIds) {
    try {
      const trip = await confirmTrip(id, transaction.id);
      if (trip) (trip.status === "cancelled" ? outcome.cancelled : outcome.confirmed).push(trip);
    } catch (err) {
      outcome.error = err;
    }
  }

  // Counted from the trips themselves: a simultaneous call may have confirmed them instead of this one. While one is
  // still to be retried the leftover isn't known.
  if (settled.credited && !outcome.error) {
    const used = (await tripModel.findByIds(tripIds))
      .filter((trip) => trip.paidTransactionId === transaction.id)
      .reduce((sum, trip) => sum + trip.totalAmount, 0);
    outcome.keptInWallet = roundMoney(transaction.amount - used);
  }
  return outcome;
}

async function confirmTrip(id: string, paidTransactionId: string): Promise<Trip | undefined> {
  const trip = await tripModel.findById(id);
  if (trip?.status !== "awaiting_payment") return undefined;
  const [driver, requestExpiryMinutes] = await Promise.all([
    driverProfileModel.findById(trip.driverUserId),
    settingModel.getValue("trips.requestExpiryMinutes"),
  ]);
  return tripModel.confirmPaid(id, {
    paidTransactionId,
    autoAccept: driver?.autoAcceptBookings ?? false,
    requestExpiryMinutes,
  });
}
