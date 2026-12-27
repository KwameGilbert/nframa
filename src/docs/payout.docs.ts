import { registry, errorResponse, successResponse } from "./registry.js";
import {
  adminListPayoutMethodsQuerySchema,
  createPayoutMethodSchema,
  markPayoutNotSentSchema,
  listPayoutsQuerySchema,
  payoutMethodListResponseSchema,
  payoutMethodPageResponseSchema,
  payoutMethodParamsSchema,
  payoutMethodResponseSchema,
  payoutPageResponseSchema,
  payoutParamsSchema,
  payoutResponseSchema,
  rejectPayoutSchema,
  requestPayoutSchema,
  staffPayoutResponseSchema,
  updatePayoutMethodSchema,
} from "../schemas/payout.schema.js";

const NOT_FOUND = errorResponse(
  "No such payout method",
  "Payout method not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
);

registry.registerPath({
  method: "post",
  path: "/payout-methods",
  tags: ["Driver - Payout Methods"],
  summary: "Choose where my earnings are paid",
  description:
    "Drivers only. Points at one of the driver's own verified mobile money or bank account payment methods, and says whether payouts are automatic (and from what balance, how often). Payouts are asked for one by one (POST /drivers/me/payouts); nothing pays out on a schedule yet. The first one becomes the primary.",
  request: { body: { content: { "application/json": { schema: createPayoutMethodSchema } } } },
  responses: {
    201: successResponse("Payout method added successfully", payoutMethodResponseSchema),
    400: errorResponse(
      "A card can't receive payouts",
      "Payouts go to a mobile money number or a bank account, not a card",
    ),
    403: errorResponse("Not a driver", "Only drivers can set up payouts"),
    404: errorResponse(
      "Not one of the driver's payment methods",
      "Payment method not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "Not verified, or already a payout method",
      "This payment method isn't verified. Remove it and save it again",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/payout-methods",
  tags: ["Driver - Payout Methods"],
  summary: "List my payout methods",
  description: "Primary first, then newest.",
  responses: {
    200: successResponse("Payout methods retrieved successfully", payoutMethodListResponseSchema),
  },
});

registry.registerPath({
  method: "patch",
  path: "/payout-methods/{id}",
  tags: ["Driver - Payout Methods"],
  summary: "Change my payout settings or primary method",
  request: {
    params: payoutMethodParamsSchema,
    body: { content: { "application/json": { schema: updatePayoutMethodSchema } } },
  },
  responses: {
    200: successResponse("Payout method updated successfully", payoutMethodResponseSchema),
    404: NOT_FOUND,
    409: errorResponse(
      "Its payment method isn't verified",
      "Only a verified payment method can be the primary payout method",
    ),
  },
});

registry.registerPath({
  method: "delete",
  path: "/payout-methods/{id}",
  tags: ["Driver - Payout Methods"],
  summary: "Remove a payout method",
  description:
    "The payment method itself stays. If it was the primary, the newest remaining one takes over.",
  request: { params: payoutMethodParamsSchema },
  responses: {
    200: successResponse("Payout method removed successfully"),
    404: NOT_FOUND,
  },
});

registry.registerPath({
  method: "get",
  path: "/admin/payout-methods",
  tags: ["Admin - Payout Methods"],
  summary: "List drivers' payout methods",
  description: "Needs payouts: read.",
  request: { query: adminListPayoutMethodsQuerySchema },
  responses: {
    200: successResponse("Payout methods retrieved successfully", payoutMethodPageResponseSchema),
  },
});

registry.registerPath({
  method: "patch",
  path: "/admin/payout-methods/{id}",
  tags: ["Admin - Payout Methods"],
  summary: "Change a driver's payout settings",
  description: "Needs payouts: update.",
  request: {
    params: payoutMethodParamsSchema,
    body: { content: { "application/json": { schema: updatePayoutMethodSchema } } },
  },
  responses: {
    200: successResponse("Payout method updated successfully", payoutMethodResponseSchema),
    404: NOT_FOUND,
    409: errorResponse(
      "Its payment method isn't verified",
      "Only a verified payment method can be the primary payout method",
    ),
  },
});

registry.registerPath({
  method: "post",
  path: "/drivers/me/payouts",
  tags: ["Driver - Payouts"],
  summary: "Ask to be paid out",
  description:
    "Drivers only. Held earnings and tips that are due are released first, then the amount leaves the wallet balance at once as a pending payout transaction, so it can't be spent or requested twice. Up to the wallet.autoWithdrawalLimit setting in 24 hours it's sent straight away: the answer is paid when it has arrived, approved while it's on its way, or failed when it was refused (the amount comes back). Above that it's pending until staff approve or reject it. The fee (wallet.mobileMoneyWithdrawalFee or wallet.bankWithdrawalFee) is taken from the amount: the driver receives netAmount. Only one payout can be waiting at a time. The amount must be at least the wallet.minWithdrawal setting and the payout method's minimumThreshold, and at most balance minus heldAmount.",
  request: { body: { content: { "application/json": { schema: requestPayoutSchema } } } },
  responses: {
    201: successResponse("Payout requested successfully", payoutResponseSchema),
    400: errorResponse(
      "Below the smallest amount, or not more than the fee",
      "Amount must be at least GHS 5",
    ),
    403: errorResponse("Not a driver", "Only drivers can request payouts"),
    404: NOT_FOUND,
    409: errorResponse(
      "Not enough balance, below the method's minimum, method not verified, or a payout already waiting",
      "Insufficient wallet balance",
    ),
    423: errorResponse("The wallet is frozen", "This wallet is frozen"),
    503: errorResponse("No payment gateway is set up", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "get",
  path: "/drivers/me/payouts",
  tags: ["Driver - Payouts"],
  summary: "List my payouts",
  description: "Newest first.",
  request: { query: listPayoutsQuerySchema },
  responses: {
    200: successResponse("Payouts retrieved successfully", payoutPageResponseSchema),
  },
});

registry.registerPath({
  method: "post",
  path: "/drivers/me/payouts/{id}/cancel",
  tags: ["Driver - Payouts"],
  summary: "Cancel a payout I asked for",
  description:
    "Only while it's still pending (no admin has approved it). The amount goes back to the wallet balance and the payout transaction becomes failed.",
  request: { params: payoutParamsSchema },
  responses: {
    200: successResponse("Payout cancelled successfully", payoutResponseSchema),
    404: errorResponse(
      "Not one of the driver's payouts",
      "Payout not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "Already approved or settled",
      "Can't change to cancelled: it is no longer pending",
    ),
  },
});

const PAYOUT_NOT_FOUND = errorResponse(
  "No such payout",
  "Payout not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
);

registry.registerPath({
  method: "post",
  path: "/admin/payouts/{id}/approve",
  tags: ["Admin - Payouts"],
  summary: "Approve a waiting payout and send it",
  description:
    "Needs payouts: update. Sends the money through the payment gateway in the same call. Read status in the answer: paid (it arrived), approved (on its way: it settles by itself) or failed (the gateway refused; failureReason says why, and the money is back in the person's wallet). A payout is never sent twice.",
  request: { params: payoutParamsSchema },
  responses: {
    200: successResponse("Payout approved successfully", staffPayoutResponseSchema),
    404: PAYOUT_NOT_FOUND,
    409: errorResponse(
      "No longer waiting, or the account to pay was removed or rejected by staff",
      "Can't change to approved: it is no longer pending",
    ),
    423: errorResponse("The person's wallet is frozen", "This wallet is frozen"),
    503: errorResponse("No payment gateway is set up", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "post",
  path: "/admin/payouts/{id}/reject",
  tags: ["Admin - Payouts"],
  summary: "Reject a waiting payout",
  description:
    "Needs payouts: update. The money goes back to the person's wallet, and the note is shown to them.",
  request: {
    params: payoutParamsSchema,
    body: { content: { "application/json": { schema: rejectPayoutSchema } } },
  },
  responses: {
    200: successResponse("Payout rejected successfully", staffPayoutResponseSchema),
    404: PAYOUT_NOT_FOUND,
    409: errorResponse("No longer waiting", "Can't change to rejected: it is no longer pending"),
  },
});

const GATEWAY_SILENT = errorResponse(
  "The gateway couldn't be asked: nothing changed",
  "Couldn't check the payout with Hubtel, try again",
);

registry.registerPath({
  method: "post",
  path: "/admin/payouts/{id}/check",
  tags: ["Admin - Payouts"],
  summary: "Ask the gateway about a sent payout now",
  description:
    "Needs payouts: update. For a payout that stays approved: asks the gateway what became of it, instead of waiting for the server to do it by itself (every minute). Read status in the answer; approved means the gateway still can't say.",
  request: { params: payoutParamsSchema },
  responses: {
    200: successResponse("Payout checked successfully", staffPayoutResponseSchema),
    404: PAYOUT_NOT_FOUND,
    409: errorResponse(
      "It was never sent, or has ended",
      "Only a payout that was sent can be checked",
    ),
    502: GATEWAY_SILENT,
  },
});

registry.registerPath({
  method: "post",
  path: "/admin/payouts/{id}/mark-not-sent",
  tags: ["Admin - Payouts"],
  summary: "Give back the money of a payout that was never sent",
  description:
    "Needs payouts: update. The last resort for a payout that is still approved 24 hours after it was sent. First look its providerReference up at the gateway: if the money did go out, this pays the person twice. The gateway is asked once more, and its answer wins when it has one: read status in the answer, which is failed when the money went back to the wallet, or paid when it had arrived after all.",
  request: {
    params: payoutParamsSchema,
    body: { content: { "application/json": { schema: markPayoutNotSentSchema } } },
  },
  responses: {
    200: successResponse("Payout updated successfully", staffPayoutResponseSchema),
    404: PAYOUT_NOT_FOUND,
    409: errorResponse(
      "Not being sent, sent less than 24 hours ago, or the gateway is still working on it",
      "Wait until 24 hours after it was sent: it may still arrive",
    ),
    502: GATEWAY_SILENT,
  },
});
