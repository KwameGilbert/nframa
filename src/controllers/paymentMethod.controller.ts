import type { Request, Response } from "express";
import { findBank } from "../config/banks.js";
import { paymentMethodModel, type PaymentMethod } from "../models/paymentMethod.model.js";
import { logActivity } from "../services/activityLog.service.js";
// Payment method checks are off (see plans/PARKED_FEATURES.md).
// import { sendPaymentMethodReviewEmail } from "../services/email.service.js";
// import { notifyPaymentMethod } from "../services/notificationEvents.service.js";
// import { registeredNameOf } from "../services/payment.service.js";
// import { userModel } from "../models/user.model.js";
// import { isSameName } from "../utils/personName.js";
import { AppError } from "../utils/AppError.js";
import { mask, maskedDetails } from "../utils/paymentDetails.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type {
  AdminListPaymentMethodsQuery,
  // AdminUpdatePaymentMethodInput,
  CreatePaymentMethodInput,
  ListPaymentMethodsQuery,
  UpdatePaymentMethodInput,
} from "../schemas/paymentMethod.schema.js";

const PAYMENT_ACTIVITY = { module: "users", targetType: "paymentMethod" } as const;
// The request body carries the full number: it never reaches the audit trail.
const NUMBER_FIELDS = ["phoneNumber", "accountNumber"];

function callerId(req: Request) {
  if (!req.auth) {
    throw AppError.unauthorized();
  }

  return req.auth.id;
}

function notFound(id: string) {
  return AppError.notFound(`Payment method not found: ${id}`);
}

// What gets saved: the details, a key that stops the same one being saved twice, and a default label.
function summarize({ type, displayName, ...details }: CreatePaymentMethodInput) {
  const d = details as Record<string, string | number>;
  switch (type) {
    case "card":
      return {
        identifier: `card:${String(d.brand).toLowerCase()}:${d.lastFourDigits}:${d.expiryMonth}/${d.expiryYear}`,
        displayName: displayName ?? `${d.brand} ending ${d.lastFourDigits}`,
        metadata: details,
      };
    case "mobile_money":
      return {
        identifier: `momo:${d.network}:${d.phoneNumber}`,
        displayName: displayName ?? `${String(d.network).toUpperCase()} ${mask(d.phoneNumber)}`,
        metadata: details,
      };
    case "bank_account": {
      const bank = findBank(d);
      if (!bank) throw AppError.badRequest("Unknown bank: choose one from GET /banks");
      return {
        identifier: `bank:${bank.code}:${d.accountNumber}`,
        displayName: displayName ?? `${bank.name} ${mask(d.accountNumber)}`,
        metadata: { ...details, bankCode: bank.code, bankName: bank.name },
      };
    }
  }
}

// Full phone and account numbers stay in the database: every response and audit entry gets this view.
export function paymentMethodView(method: PaymentMethod) {
  return {
    id: method.id,
    userId: method.userId,
    userRole: method.userRole,
    type: method.type,
    displayName: method.displayName,
    details: maskedDetails(method.type, method.metadata),
    verificationStatus: method.verificationStatus,
    verifiedAt: method.verificationCompletedAt,
    isPrimary: method.isPrimary,
    createdAt: method.createdAt,
    updatedAt: method.updatedAt,
  };
}

// The same with who the gateway says it belongs to. Never for the person who saved it: they could use the app to find
// out who owns any number.
function staffPaymentMethodView(method: PaymentMethod) {
  return {
    ...paymentMethodView(method),
    registeredName: method.registeredName,
    verifiedByName: method.verifiedByName,
  };
}

// Payment method checks are off (see plans/PARKED_FEATURES.md).
// // Verifies an account whose registered name is plainly the person's own. Any other answer, or none, leaves it for
// // staff, who see both names. The account name they typed isn't used: it proves nothing.
// async function checkRegisteredName(method: PaymentMethod): Promise<PaymentMethod> {
//   if (method.type === "card") return method;
//   const [user, name] = await Promise.all([
//     userModel.findById(method.userId),
//     registeredNameOf({ type: method.type, details: method.metadata }),
//   ]);
//   if (!name) return method;
//   const named = await paymentMethodModel.setRegisteredName(method.id, name);
//   const verified =
//     named &&
//     isSameName(name, user?.fullName ?? "") &&
//     (await paymentMethodModel.setVerification(method.id, "verified", { byName: true }));
//   return verified || named || method;
// }

export async function createPaymentMethod(req: Request, res: Response) {
  const userId = callerId(req);
  const role = req.auth?.role;
  if (role !== "rider" && role !== "driver") {
    throw AppError.forbidden("Only riders and drivers can save payment methods");
  }

  const input = req.validated.body as CreatePaymentMethodInput;
  const method = await paymentMethodModel.createMethod({
    userId,
    userRole: role,
    type: input.type,
    ...summarize(input),
  });

  sendCreated(res, "Payment method saved successfully", paymentMethodView(method));

  logActivity(req, {
    ...PAYMENT_ACTIVITY,
    action: "paymentMethod.create",
    description: `Saved a ${method.type.replace("_", " ")} payment method`,
    targetId: method.id,
    after: paymentMethodView(method),
    redact: NUMBER_FIELDS,
  });
}

export async function listPaymentMethods(req: Request, res: Response) {
  const { verified } = req.validated.query as ListPaymentMethodsQuery;
  const methods = await paymentMethodModel.listByUser(callerId(req), verified);

  sendSuccess(res, "Payment methods retrieved successfully", {
    items: methods.map(paymentMethodView),
  });
}

export async function getPaymentMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const method = await paymentMethodModel.findOwned(id, callerId(req));
  if (!method) {
    throw notFound(id);
  }

  sendSuccess(res, "Payment method retrieved successfully", paymentMethodView(method));
}

// Only the label and which one is the default can change. Anything else means saving a new method.
export async function updatePaymentMethod(req: Request, res: Response) {
  const userId = callerId(req);
  const { id } = req.validated.params as { id: string };
  const input = req.validated.body as UpdatePaymentMethodInput;

  const existing = await paymentMethodModel.findOwned(id, userId);
  if (!existing) {
    throw notFound(id);
  }
  if (input.isPrimary && !existing.isVerified) {
    throw AppError.conflict("Only a verified payment method can be your primary one");
  }

  let updated: PaymentMethod | undefined = existing;
  if (input.displayName !== undefined) {
    updated = await paymentMethodModel.rename(id, input.displayName);
  }
  if (updated && input.isPrimary) {
    updated = await paymentMethodModel.setPrimary(id, userId);
  }
  if (!updated) {
    throw notFound(id);
  }

  sendSuccess(res, "Payment method updated successfully", paymentMethodView(updated));

  logActivity(req, {
    ...PAYMENT_ACTIVITY,
    action: "paymentMethod.update",
    description: "Updated a payment method",
    targetId: id,
    before: paymentMethodView(existing),
    after: paymentMethodView(updated),
  });
}

export async function deletePaymentMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const existing = await paymentMethodModel.findOwned(id, callerId(req));
  // Payment method checks are off. With them on, one staff rejected is kept, hidden, so that removing it and saving it
  // again doesn't undo their decision:
  // const removed =
  //   existing &&
  //   (existing.verificationStatus === "failed"
  //     ? await paymentMethodModel.deactivate(id)
  //     : await paymentMethodModel.remove(id));
  const removed = existing && (await paymentMethodModel.remove(id));
  if (!removed) {
    throw notFound(id);
  }

  sendSuccess(res, "Payment method removed successfully");

  logActivity(req, {
    ...PAYMENT_ACTIVITY,
    action: "paymentMethod.delete",
    description: "Removed a payment method",
    targetId: id,
    before: paymentMethodView(existing),
  });
}

export async function adminListPaymentMethods(req: Request, res: Response) {
  const query = req.validated.query as AdminListPaymentMethodsQuery;
  const { items, totalItems } = await paymentMethodModel.adminList(query);

  sendSuccess(res, "Payment methods retrieved successfully", {
    items: items.map(staffPaymentMethodView),
    pagination: {
      page: query.page,
      limit: query.limit,
      totalItems,
      totalPages: Math.ceil(totalItems / query.limit),
    },
  });
}

// Payment method checks are off (see plans/PARKED_FEATURES.md).
// // For the accounts whose name the gateway didn't match, or couldn't look up.
// export async function adminUpdatePaymentMethod(req: Request, res: Response) {
//   const { id } = req.validated.params as { id: string };
//   const { verificationStatus } = req.validated.body as AdminUpdatePaymentMethodInput;
//
//   const existing = await paymentMethodModel.findActive(id);
//   if (!existing) {
//     throw notFound(id);
//   }
//
//   const updated = await paymentMethodModel.setVerification(id, verificationStatus);
//   if (!updated) {
//     throw notFound(id);
//   }
//
//   sendSuccess(res, "Payment method updated successfully", staffPaymentMethodView(updated));
//
//   if (verificationStatus !== "pending" && existing.verificationStatus !== verificationStatus) {
//     void sendPaymentMethodReviewEmail(updated.userId, updated.displayName, verificationStatus);
//     void notifyPaymentMethod(
//       updated.userId,
//       verificationStatus === "verified" ? "verified" : "failed",
//     );
//   }
//
//   logActivity(req, {
//     ...PAYMENT_ACTIVITY,
//     action: "paymentMethod.setVerification",
//     description: `Set a payment method to ${verificationStatus}`,
//     targetId: id,
//     before: staffPaymentMethodView(existing),
//     after: staffPaymentMethodView(updated),
//   });
// }

export async function adminDeletePaymentMethod(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const existing = await paymentMethodModel.findActive(id);
  // Soft delete, disabled for now in favour of a hard delete:
  // if (!existing || !(await paymentMethodModel.deactivate(id))) {
  if (!existing || !(await paymentMethodModel.remove(id))) {
    throw notFound(id);
  }

  sendSuccess(res, "Payment method removed successfully");

  logActivity(req, {
    ...PAYMENT_ACTIVITY,
    action: "paymentMethod.adminDelete",
    description: "Removed a payment method",
    targetId: id,
    before: paymentMethodView(existing),
  });
}
