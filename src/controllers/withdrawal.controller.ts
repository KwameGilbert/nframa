import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import { paymentMethodModel, type PaymentMethod } from "../models/paymentMethod.model.js";
import { payoutModel } from "../models/payout.model.js";
import { userModel, type User } from "../models/user.model.js";
import { walletModel } from "../models/wallet.model.js";
import { logActivity } from "../services/activityLog.service.js";
import {
  getWithdrawalTerms,
  isOwnNumber,
  isPayable,
  payoutView,
  requestPayout,
  withdrawalFee,
} from "../services/payout.service.js";
import { AppError } from "../utils/AppError.js";
import { maskedDetails } from "../utils/paymentDetails.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type { ListPayoutsQuery, RequestWithdrawalInput } from "../schemas/payout.schema.js";

// A rider's wallet money going back to them. Drivers have the same thing as payouts (payout.controller.ts).
const WITHDRAWAL_ACTIVITY = { module: "payouts", targetType: "payout" } as const;

function riderId(req: Request) {
  if (!req.auth) {
    throw AppError.unauthorized();
  }
  if (req.auth.role !== "rider") {
    throw AppError.forbidden("Only riders can withdraw here");
  }
  return req.auth.id;
}

async function loadUser(id: string): Promise<User> {
  const user = await userModel.findById(id);
  if (!user) throw AppError.unauthorized();
  return user;
}

// Why money can't go to this account, if it can't. The rider's own sign-in number needs no check by staff.
function blockedReason(method: PaymentMethod, user: User): string | null {
  if (method.type === "card")
    return "Withdraw to a mobile money number or a bank account, not a card";
  if (!isPayable(method)) return "Money can only be sent to a Ghana mobile money number";
  if (method.isVerified) return null;
  if (method.verificationStatus === "failed") {
    return "We couldn't verify this account. Remove it and save it again with the correct details";
  }
  return isOwnNumber(method, user)
    ? null
    : "Our team has to verify this account before you can withdraw to it";
}

export async function getWithdrawalOptions(req: Request, res: Response) {
  const userId = riderId(req);
  const [user, terms, methods, availableBalance] = await Promise.all([
    loadUser(userId),
    getWithdrawalTerms(),
    paymentMethodModel.listByUser(userId),
    walletModel.getAvailableBalance(userId),
  ]);

  sendSuccess(res, "Withdrawal options retrieved successfully", {
    availableBalance,
    minimumAmount: terms.minimumAmount,
    automaticLimit: terms.automaticLimit,
    currency: constants.payments.CURRENCY,
    destinations: methods.flatMap((method) => {
      if (method.type === "card") return [];
      const reason = blockedReason(method, user);
      return {
        paymentMethodId: method.id,
        type: method.type,
        displayName: method.displayName,
        details: maskedDetails(method.type, method.metadata),
        fee: withdrawalFee(method.type, terms),
        canWithdraw: reason === null,
        reason,
      };
    }),
  });
}

export async function requestWithdrawal(req: Request, res: Response) {
  const userId = riderId(req);
  const { amount, paymentMethodId } = req.validated.body as RequestWithdrawalInput;

  const [user, method] = await Promise.all([
    loadUser(userId),
    paymentMethodModel.findOwned(paymentMethodId, userId),
  ]);
  if (!method) {
    throw AppError.notFound(`Payment method not found: ${paymentMethodId}`);
  }
  const reason = blockedReason(method, user);
  if (method.type === "card" || reason) {
    throw AppError.conflict(reason!);
  }
  const payout = await requestPayout({ user, method, amount });

  sendCreated(res, "Withdrawal requested successfully", payoutView(payout));

  logActivity(req, {
    ...WITHDRAWAL_ACTIVITY,
    action: "withdrawal.request",
    description: `Asked to withdraw ${constants.payments.CURRENCY} ${payout.amount.toFixed(2)}`,
    targetId: payout.id,
    after: payoutView(payout),
  });
}

export async function listWithdrawals(req: Request, res: Response) {
  const query = req.validated.query as ListPayoutsQuery;
  const { totalItems, items } = await payoutModel.listByUser(riderId(req), query);

  sendSuccess(res, "Withdrawals retrieved successfully", {
    items: items.map(payoutView),
    pagination: {
      page: query.page,
      limit: query.limit,
      totalItems,
      totalPages: Math.ceil(totalItems / query.limit),
    },
  });
}

export async function cancelWithdrawal(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const payout = await payoutModel.cancel(id, riderId(req));
  if (!payout) {
    throw AppError.notFound(`Withdrawal not found: ${id}`);
  }

  sendSuccess(res, "Withdrawal cancelled successfully", payoutView(payout));

  logActivity(req, {
    ...WITHDRAWAL_ACTIVITY,
    action: "withdrawal.cancel",
    description: `Cancelled a withdrawal of ${constants.payments.CURRENCY} ${payout.amount.toFixed(2)}`,
    targetId: payout.id,
    before: { status: "pending" },
    after: { status: payout.status },
  });
}
