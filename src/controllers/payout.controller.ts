import type { Request, Response } from "express";
import { paymentMethodModel } from "../models/paymentMethod.model.js";
import { payoutModel, type Payout } from "../models/payout.model.js";
import { payoutMethodModel, type PayoutMethodWithPayment } from "../models/payoutMethod.model.js";
import { userModel } from "../models/user.model.js";
import { logActivity } from "../services/activityLog.service.js";
import { sendPayoutMethodEmail } from "../services/email.service.js";
import { notifyPayout } from "../services/notificationEvents.service.js";
import {
  approvePayout,
  checkPayout,
  markPayoutNotSent,
  payoutView,
  rejectPayout,
  requestPayout,
  staffPayoutView,
  type PayoutOutcome,
} from "../services/payout.service.js";
import { AppError } from "../utils/AppError.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type {
  AdminListPayoutMethodsQuery,
  CreatePayoutMethodInput,
  ListPayoutsQuery,
  MarkPayoutNotSentInput,
  RejectPayoutInput,
  RequestPayoutInput,
  UpdatePayoutMethodInput,
} from "../schemas/payout.schema.js";

const PAYOUT_ACTIVITY = { module: "payouts", targetType: "payoutMethod" } as const;

function callerId(req: Request) {
  if (!req.auth) {
    throw AppError.unauthorized();
  }

  return req.auth.id;
}

function notFound(id: string) {
  return AppError.notFound(`Payout method not found: ${id}`);
}

function payoutMethodView(method: PayoutMethodWithPayment) {
  return {
    id: method.id,
    driverUserId: method.driverUserId,
    paymentMethodId: method.paymentMethodId,
    isAutomatic: method.isAutomatic,
    minimumThreshold: method.minimumThreshold,
    payoutFrequency: method.payoutFrequency,
    isPrimary: method.isPrimary,
    paymentMethod: {
      type: method.paymentType,
      displayName: method.paymentDisplayName,
      verificationStatus: method.paymentVerificationStatus,
    },
    createdAt: method.createdAt,
    updatedAt: method.updatedAt,
  };
}

// Shared by the driver and the admin routes.
async function applyUpdate(method: PayoutMethodWithPayment, input: UpdatePayoutMethodInput) {
  const { isPrimary, ...settings } = input;
  if (isPrimary && method.paymentVerificationStatus !== "verified") {
    throw AppError.conflict("Only a verified payment method can be the primary payout method");
  }

  let updated: PayoutMethodWithPayment | undefined = method;
  if (Object.keys(settings).length > 0) {
    updated = await payoutMethodModel.updateSettings(method.id, settings);
  }
  if (updated && isPrimary) {
    updated = await payoutMethodModel.setPrimary(method.id, method.driverUserId);
  }
  if (!updated) {
    throw notFound(method.id);
  }
  return updated;
}

export async function createPayoutMethod(req: Request, res: Response) {
  const driverUserId = callerId(req);
  if (req.auth?.role !== "driver") {
    throw AppError.forbidden("Only drivers can set up payouts");
  }

  const { paymentMethodId, ...settings } = req.validated.body as CreatePayoutMethodInput;

  const payment = await paymentMethodModel.findOwned(paymentMethodId, driverUserId);
  if (!payment) {
    throw AppError.notFound(`Payment method not found: ${paymentMethodId}`);
  }
  if (payment.type === "card") {
    throw AppError.badRequest("Payouts go to a mobile money number or a bank account, not a card");
  }
  if (!payment.isVerified) {
    throw AppError.conflict("This payment method isn't verified. Remove it and save it again");
  }

  const method = await payoutMethodModel.createMethod(paymentMethodId, driverUserId, settings);

  sendCreated(res, "Payout method added successfully", payoutMethodView(method));
  void sendPayoutMethodEmail(driverUserId, method.paymentDisplayName, "added");
  void notifyPayout(driverUserId, "added");

  logActivity(req, {
    ...PAYOUT_ACTIVITY,
    action: "payoutMethod.create",
    description: "Added a payout method",
    targetId: method.id,
    after: payoutMethodView(method),
  });
}

export async function listPayoutMethods(req: Request, res: Response) {
  const methods = await payoutMethodModel.listByDriver(callerId(req));

  sendSuccess(res, "Payout methods retrieved successfully", {
    items: methods.map(payoutMethodView),
  });
}

export async function updatePayoutMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const input = req.validated.body as UpdatePayoutMethodInput;

  const existing = await payoutMethodModel.findOwned(id, callerId(req));
  if (!existing) {
    throw notFound(id);
  }

  const updated = await applyUpdate(existing, input);

  sendSuccess(res, "Payout method updated successfully", payoutMethodView(updated));

  logActivity(req, {
    ...PAYOUT_ACTIVITY,
    action: "payoutMethod.update",
    description: "Updated a payout method",
    targetId: id,
    before: payoutMethodView(existing),
    after: payoutMethodView(updated),
  });
}

export async function deletePayoutMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const existing = await payoutMethodModel.findOwned(id, callerId(req));
  if (!existing) {
    throw notFound(id);
  }

  await payoutMethodModel.remove(id);

  sendSuccess(res, "Payout method removed successfully");
  void sendPayoutMethodEmail(existing.driverUserId, existing.paymentDisplayName, "removed");
  void notifyPayout(existing.driverUserId, "removed");

  logActivity(req, {
    ...PAYOUT_ACTIVITY,
    action: "payoutMethod.delete",
    description: "Removed a payout method",
    targetId: id,
    before: payoutMethodView(existing),
  });
}

export async function adminListPayoutMethods(req: Request, res: Response) {
  const query = req.validated.query as AdminListPayoutMethodsQuery;
  const { items, totalItems } = await payoutMethodModel.adminList(query);

  sendSuccess(res, "Payout methods retrieved successfully", {
    items: items.map(payoutMethodView),
    pagination: {
      page: query.page,
      limit: query.limit,
      totalItems,
      totalPages: Math.ceil(totalItems / query.limit),
    },
  });
}

export async function adminUpdatePayoutMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const input = req.validated.body as UpdatePayoutMethodInput;

  const existing = await payoutMethodModel.findWithPayment(id);
  if (!existing) {
    throw notFound(id);
  }

  const updated = await applyUpdate(existing, input);

  sendSuccess(res, "Payout method updated successfully", payoutMethodView(updated));

  logActivity(req, {
    ...PAYOUT_ACTIVITY,
    action: "payoutMethod.adminUpdate",
    description: "Updated a driver's payout method",
    targetId: id,
    before: payoutMethodView(existing),
    after: payoutMethodView(updated),
  });
}

// userId again, under the name the driver app reads.
function driverPayoutView(payout: Payout) {
  return {
    ...payoutView(payout),
    driverUserId: payout.userId,
    payoutMethodId: payout.payoutMethodId,
  };
}

export async function requestDriverPayout(req: Request, res: Response) {
  const driverUserId = callerId(req);
  if (req.auth?.role !== "driver") {
    throw AppError.forbidden("Only drivers can request payouts");
  }

  const { amount, payoutMethodId } = req.validated.body as RequestPayoutInput;

  const method = await payoutMethodModel.findOwned(payoutMethodId, driverUserId);
  if (!method) {
    throw notFound(payoutMethodId);
  }
  if (method.paymentVerificationStatus !== "verified") {
    throw AppError.conflict(
      "This payout method's account isn't verified. Remove it and save it again",
    );
  }
  if (amount < method.minimumThreshold) {
    throw AppError.conflict(`The minimum payout to this method is GHS ${method.minimumThreshold}`);
  }

  const [user, paymentMethod] = await Promise.all([
    userModel.findById(driverUserId),
    paymentMethodModel.findOwned(method.paymentMethodId, driverUserId),
  ]);
  if (!user || !paymentMethod) {
    throw notFound(payoutMethodId);
  }

  const payout = await requestPayout({
    user,
    method: paymentMethod,
    payoutMethodId,
    amount,
  });

  sendCreated(res, "Payout requested successfully", driverPayoutView(payout));

  logActivity(req, {
    module: "payouts",
    targetType: "payout",
    action: "payout.request",
    description: `Requested a payout of GHS ${payout.amount}`,
    targetId: payout.id,
    after: driverPayoutView(payout),
  });
}

export async function listPayouts(req: Request, res: Response) {
  const query = req.validated.query as ListPayoutsQuery;
  const { totalItems, items } = await payoutModel.listByUser(callerId(req), query);

  sendSuccess(res, "Payouts retrieved successfully", {
    items: items.map(driverPayoutView),
    pagination: {
      page: query.page,
      limit: query.limit,
      totalItems,
      totalPages: Math.ceil(totalItems / query.limit),
    },
  });
}

export async function cancelPayout(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const payout = await payoutModel.cancel(id, callerId(req));
  if (!payout) {
    throw AppError.notFound(`Payout not found: ${id}`);
  }

  sendSuccess(res, "Payout cancelled successfully", driverPayoutView(payout));

  logActivity(req, {
    module: "payouts",
    targetType: "payout",
    action: "payout.cancel",
    description: `Cancelled a payout of GHS ${payout.amount}`,
    targetId: payout.id,
    before: { status: "pending" },
    after: { status: payout.status },
  });
}

// Staff deciding on a rider's or driver's waiting payout.
export async function adminApprovePayout(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const payout = await approvePayout(id, callerId(req));
  if (!payout) {
    throw AppError.notFound(`Payout not found: ${id}`);
  }

  sendSuccess(res, "Payout approved successfully", staffPayoutView(payout));
  logDecision(req, payout, "approve");
}

export async function adminRejectPayout(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const { note } = req.validated.body as RejectPayoutInput;

  const payout = await rejectPayout(id, callerId(req), note);
  if (!payout) {
    throw AppError.notFound(`Payout not found: ${id}`);
  }

  sendSuccess(res, "Payout rejected successfully", staffPayoutView(payout));
  logDecision(req, payout, "reject");
}

// For a payout whose result never came: asks the gateway now rather than waiting for the background job.
export async function adminCheckPayout(req: Request, res: Response) {
  const payout = await loadPayout(req);
  if (payout.status !== "approved" && payout.status !== "paid") {
    throw AppError.conflict("Only a payout that was sent can be checked");
  }
  const outcome = await checkPayout(payout);

  sendSuccess(res, "Payout checked successfully", staffPayoutView(outcome.payout));
  logResult(req, payout, outcome, "payout.check", "Checked a payout with the gateway");
}

export async function adminMarkPayoutNotSent(req: Request, res: Response) {
  const { reason } = req.validated.body as MarkPayoutNotSentInput;
  const payout = await loadPayout(req);
  const outcome = await markPayoutNotSent(payout, reason);

  // Asking the gateway once more may have shown that it was paid after all: read status in the answer.
  sendSuccess(res, "Payout updated successfully", staffPayoutView(outcome.payout));
  logResult(req, payout, outcome, "payout.markNotSent", "Marked a payout as not sent");
}

async function loadPayout(req: Request): Promise<Payout> {
  const { id } = req.validated.params as { id: string };
  const payout = await payoutModel.findById(id);
  if (!payout) {
    throw AppError.notFound(`Payout not found: ${id}`);
  }
  return payout;
}

function logResult(
  req: Request,
  before: Payout,
  { payout, changed }: PayoutOutcome,
  action: string,
  what: string,
) {
  if (!changed) return;
  logActivity(req, {
    module: "payouts",
    targetType: "payout",
    action,
    description: `${what}: GHS ${payout.amount.toFixed(2)} is now ${payout.status}`,
    targetId: payout.id,
    before: staffPayoutView(before),
    after: staffPayoutView(payout),
  });
}

function logDecision(req: Request, payout: Payout, decision: "approve" | "reject") {
  logActivity(req, {
    module: "payouts",
    targetType: "payout",
    action: `payout.${decision}`,
    description: `${decision === "approve" ? "Approved" : "Rejected"} a payout of GHS ${payout.amount.toFixed(2)}`,
    targetId: payout.id,
    before: { status: "pending" },
    after: staffPayoutView(payout),
  });
}
