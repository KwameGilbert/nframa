import type { Request, Response } from "express";
import { paidTripIds, transactionModel } from "../models/transaction.model.js";
import { tripModel } from "../models/trip.model.js";
import { walletModel } from "../models/wallet.model.js";
import { logActivity } from "../services/activityLog.service.js";
import { startTripPayment } from "../services/tripPayment.service.js";
import { AppError } from "../utils/AppError.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import { settleAndAnnounce } from "./wallet.controller.js";
import type { StartTripPaymentInput } from "../schemas/tripPayment.schema.js";

function riderId(req: Request): string {
  if (req.auth?.role !== "rider") {
    throw AppError.forbidden("Only riders can pay for trips");
  }
  return req.auth.id;
}

export async function startPayment(req: Request, res: Response) {
  const userId = riderId(req);
  const { tripIds, method, paymentMethodId } = req.validated.body as StartTripPaymentInput;

  // A frozen wallet can't hold money for a trip, so the rider would pay for nothing.
  if ((await walletModel.getWallet(userId)).status === "frozen") {
    throw AppError.locked("This wallet is frozen");
  }
  await tripModel.settleStale({ riderUserId: userId });
  const { transaction, checkout } = await startTripPayment(userId, tripIds, {
    method,
    paymentMethodId,
  });

  sendCreated(res, "Payment started successfully", {
    reference: transaction.providerReference,
    method,
    authorizationUrl: checkout.checkoutUrl,
    accessCode: checkout.accessCode,
    amount: transaction.amount,
    currency: transaction.currency,
    tripIds,
  });

  logActivity(req, {
    module: "trips",
    targetType: "transaction",
    action: "trip.payment_started",
    description: `Started a ${transaction.currency} ${transaction.amount.toFixed(2)} payment for ${tripIds.length} trip${tripIds.length === 1 ? "" : "s"}`,
    targetId: transaction.id,
    after: transaction,
  });
}

// For the app to call when the rider comes back from the gateway's page, in case the webhook is late.
export async function verifyPayment(req: Request, res: Response) {
  const userId = riderId(req);
  const { reference } = req.validated.params as { reference: string };
  const payment = await transactionModel.findByReference(reference);
  if (!payment || payment.userId !== userId || paidTripIds(payment).length === 0) {
    throw AppError.notFound(`Trip payment not found: ${reference}`);
  }

  await settleAndAnnounce(req, payment, async ({ transaction, declined }) => {
    // After settling, never before: a payment made just in time must count, however late it's checked.
    await tripModel.settleStale({ riderUserId: userId });
    const tripIds = paidTripIds(transaction);
    const trips = await tripModel.findByIds(tripIds);

    sendSuccess(res, "Payment retrieved successfully", {
      reference: transaction.providerReference,
      status: declined ? "declined" : transaction.status,
      amount: transaction.amount,
      currency: transaction.currency,
      trips: tripIds.flatMap((id) => {
        const trip = trips.find((found) => found.id === id);
        return trip ? [{ id, status: trip.status }] : [];
      }),
    });
  });
}
