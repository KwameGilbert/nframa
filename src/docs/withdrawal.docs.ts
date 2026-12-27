import { registry, errorResponse, successResponse } from "./registry.js";
import {
  listPayoutsQuerySchema,
  payoutParamsSchema,
  requestWithdrawalSchema,
  withdrawalOptionsResponseSchema,
  withdrawalPageResponseSchema,
  withdrawalResponseSchema,
} from "../schemas/payout.schema.js";

const TAGS = ["Rider - Withdrawals"];
const NOT_A_RIDER = errorResponse("Not a rider", "Only riders can withdraw here");

registry.registerPath({
  method: "get",
  path: "/riders/me/withdrawals/options",
  tags: TAGS,
  summary: "What I can withdraw, and where to",
  description:
    "Everything the withdraw screen needs: how much can be withdrawn now, the smallest amount, and the rider's saved mobile money and bank accounts (never cards) with the fee for each and whether money can go there yet. Every account works as soon as it's saved, unless the payment gateway can't pay it or staff rejected it in the past. Save accounts with POST /payment-methods.",
  responses: {
    200: successResponse(
      "Withdrawal options retrieved successfully",
      withdrawalOptionsResponseSchema,
    ),
    403: NOT_A_RIDER,
  },
});

registry.registerPath({
  method: "post",
  path: "/riders/me/withdrawals",
  tags: TAGS,
  summary: "Withdraw money from my wallet",
  description:
    "The whole amount leaves the wallet at once; the fee is taken from it, so the rider receives netAmount. Up to the wallet.autoWithdrawalLimit setting in 24 hours it's sent straight away: the answer is paid when it has arrived, approved while it's on its way (read the list again for the result), or failed when it was refused (the money is back in the wallet). Above that it's pending until staff approve it. One withdrawal at a time.",
  request: { body: { content: { "application/json": { schema: requestWithdrawalSchema } } } },
  responses: {
    201: successResponse("Withdrawal requested successfully", withdrawalResponseSchema),
    400: errorResponse(
      "Below the smallest amount, or not more than the fee",
      "Amount must be at least GHS 5",
    ),
    403: NOT_A_RIDER,
    404: errorResponse(
      "Not one of the rider's payment methods",
      "Payment method not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "Not enough balance, an account money can't go to, or another withdrawal still open",
      "We couldn't verify this account. Remove it and save it again with the correct details",
    ),
    423: errorResponse("The wallet is frozen", "This wallet is frozen"),
    503: errorResponse("No payment gateway is set up", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "get",
  path: "/riders/me/withdrawals",
  tags: TAGS,
  summary: "List my withdrawals",
  description: "Newest first.",
  request: { query: listPayoutsQuerySchema },
  responses: {
    200: successResponse("Withdrawals retrieved successfully", withdrawalPageResponseSchema),
    403: NOT_A_RIDER,
  },
});

registry.registerPath({
  method: "post",
  path: "/riders/me/withdrawals/{id}/cancel",
  tags: TAGS,
  summary: "Cancel a withdrawal I asked for",
  description: "Only while it's pending. The whole amount goes back to the wallet.",
  request: { params: payoutParamsSchema },
  responses: {
    200: successResponse("Withdrawal cancelled successfully", withdrawalResponseSchema),
    403: NOT_A_RIDER,
    404: errorResponse(
      "Not one of the rider's withdrawals",
      "Withdrawal not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "Already being sent, or settled",
      "Can't change to cancelled: it is no longer pending",
    ),
  },
});
