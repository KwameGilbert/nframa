import { Router } from "express";
import { validate } from "../middlewares/validate.js";
import { authenticate } from "../middlewares/authenticate.js";
import { requirePermission } from "../middlewares/authorize.js";
import { payoutBrowseLimit, payoutIpLimit, payoutLimit } from "../middlewares/rateLimit.js";
import {
  adminListPayoutMethodsQuerySchema,
  createPayoutMethodSchema,
  markPayoutNotSentSchema,
  listPayoutsQuerySchema,
  payoutMethodParamsSchema,
  payoutParamsSchema,
  rejectPayoutSchema,
  requestPayoutSchema,
  requestWithdrawalSchema,
  updatePayoutMethodSchema,
} from "../schemas/payout.schema.js";
import {
  adminApprovePayout,
  adminCheckPayout,
  adminListPayoutMethods,
  adminMarkPayoutNotSent,
  adminRejectPayout,
  adminUpdatePayoutMethod,
  cancelPayout,
  createPayoutMethod,
  deletePayoutMethod,
  listPayoutMethods,
  listPayouts,
  requestDriverPayout,
  updatePayoutMethod,
} from "../controllers/payout.controller.js";
import {
  cancelWithdrawal,
  getWithdrawalOptions,
  listWithdrawals,
  requestWithdrawal,
} from "../controllers/withdrawal.controller.js";

export const payoutRouter = Router();

// A driver's own payout methods: the controller only ever looks at the caller's rows.
payoutRouter.post(
  "/payout-methods",
  authenticate,
  validate({ body: createPayoutMethodSchema }),
  createPayoutMethod,
);

payoutRouter.get("/payout-methods", authenticate, listPayoutMethods);

payoutRouter.patch(
  "/payout-methods/:id",
  authenticate,
  validate({ params: payoutMethodParamsSchema, body: updatePayoutMethodSchema }),
  updatePayoutMethod,
);

payoutRouter.delete(
  "/payout-methods/:id",
  authenticate,
  validate({ params: payoutMethodParamsSchema }),
  deletePayoutMethod,
);

// A driver's own payouts.
payoutRouter.post(
  "/drivers/me/payouts",
  payoutIpLimit,
  authenticate,
  payoutLimit,
  validate({ body: requestPayoutSchema }),
  requestDriverPayout,
);

payoutRouter.get(
  "/drivers/me/payouts",
  payoutIpLimit,
  authenticate,
  payoutLimit,
  validate({ query: listPayoutsQuerySchema }),
  listPayouts,
);

payoutRouter.post(
  "/drivers/me/payouts/:id/cancel",
  payoutIpLimit,
  authenticate,
  payoutLimit,
  validate({ params: payoutParamsSchema }),
  cancelPayout,
);

// A rider's own withdrawals.
payoutRouter.get(
  "/riders/me/withdrawals/options",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  getWithdrawalOptions,
);

payoutRouter.post(
  "/riders/me/withdrawals",
  payoutIpLimit,
  authenticate,
  payoutLimit,
  validate({ body: requestWithdrawalSchema }),
  requestWithdrawal,
);

payoutRouter.get(
  "/riders/me/withdrawals",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  validate({ query: listPayoutsQuerySchema }),
  listWithdrawals,
);

payoutRouter.post(
  "/riders/me/withdrawals/:id/cancel",
  payoutIpLimit,
  authenticate,
  payoutLimit,
  validate({ params: payoutParamsSchema }),
  cancelWithdrawal,
);

// Staff.
payoutRouter.post(
  "/admin/payouts/:id/approve",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  requirePermission("payouts", "update"),
  validate({ params: payoutParamsSchema }),
  adminApprovePayout,
);

payoutRouter.post(
  "/admin/payouts/:id/reject",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  requirePermission("payouts", "update"),
  validate({ params: payoutParamsSchema, body: rejectPayoutSchema }),
  adminRejectPayout,
);

payoutRouter.post(
  "/admin/payouts/:id/check",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  requirePermission("payouts", "update"),
  validate({ params: payoutParamsSchema }),
  adminCheckPayout,
);

payoutRouter.post(
  "/admin/payouts/:id/mark-not-sent",
  payoutIpLimit,
  authenticate,
  payoutBrowseLimit,
  requirePermission("payouts", "update"),
  validate({ params: payoutParamsSchema, body: markPayoutNotSentSchema }),
  adminMarkPayoutNotSent,
);

payoutRouter.get(
  "/admin/payout-methods",
  authenticate,
  requirePermission("payouts", "read"),
  validate({ query: adminListPayoutMethodsQuerySchema }),
  adminListPayoutMethods,
);

payoutRouter.patch(
  "/admin/payout-methods/:id",
  authenticate,
  requirePermission("payouts", "update"),
  validate({ params: payoutMethodParamsSchema, body: updatePayoutMethodSchema }),
  adminUpdatePayoutMethod,
);
