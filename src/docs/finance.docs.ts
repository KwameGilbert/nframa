import { errorResponse, successResponse, registry } from "./registry.js";
import {
  financeOverviewResponseSchema,
  financePayoutListResponseSchema,
  financeTransactionListResponseSchema,
  financeTransactionParamsSchema,
  financeTransactionResponseSchema,
  financeWalletListResponseSchema,
  financeWalletParamsSchema,
  gatewayBalancesResponseSchema,
  gatewayTransferResponseSchema,
  listFinancePayoutsQuerySchema,
  listFinanceTransactionsQuerySchema,
  listFinanceWalletsQuerySchema,
  listWalletTransactionsQuerySchema,
  moveGatewayMoneySchema,
} from "../schemas/finance.schema.js";

const common = {
  tags: ["Admin - Finance"],
  security: [{ bearerAuth: [] }],
};

const unauthorized = errorResponse("Missing or invalid access token");
const forbidden = errorResponse("Missing permission: read on finance");

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/overview",
  summary: "Get the finance overview",
  description:
    "The money picture in one call: GMV (successful trip and wait charges) and revenue (platform fees), ever and today; what the platform owes riders and drivers (wallet balances and drivers' held earnings); open payouts (pending and approved); frozen wallets; and top-ups in vs payouts out per day for the last 7 days. Days are UTC. Needs finance: read.",
  responses: {
    200: successResponse("Finance overview retrieved successfully", financeOverviewResponseSchema),
    401: unauthorized,
    403: forbidden,
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/transactions",
  summary: "List all transactions",
  description:
    "The whole ledger, every user's wallet plus the platform's fee rows, newest first, with credit and debit totals over the filtered set. Needs finance: read.",
  request: { query: listFinanceTransactionsQuerySchema },
  responses: {
    200: successResponse(
      "Transactions retrieved successfully",
      financeTransactionListResponseSchema,
    ),
    400: errorResponse("A filter is invalid, or from is after to"),
    401: unauthorized,
    403: forbidden,
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/transactions/{id}",
  summary: "Get a transaction",
  description: "One ledger row with its owner. Needs finance: read.",
  request: { params: financeTransactionParamsSchema },
  responses: {
    200: successResponse("Transaction retrieved successfully", financeTransactionResponseSchema),
    400: errorResponse("id is not a UUID"),
    401: unauthorized,
    403: forbidden,
    404: errorResponse("Transaction not found"),
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/wallets",
  summary: "List wallets",
  description:
    "Riders' and drivers' wallets, largest balance first, with lifetime top-ups and earnings and the latest activity. Totals cover the filtered set. Needs finance: read.",
  request: { query: listFinanceWalletsQuerySchema },
  responses: {
    200: successResponse("Wallets retrieved successfully", financeWalletListResponseSchema),
    400: errorResponse("A filter is invalid"),
    401: unauthorized,
    403: forbidden,
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/wallets/{userId}/transactions",
  summary: "List a wallet's transactions",
  description:
    "The same list as GET /admin/finance/transactions, for one user's wallet. Needs finance: read.",
  request: { params: financeWalletParamsSchema, query: listWalletTransactionsQuerySchema },
  responses: {
    200: successResponse(
      "Transactions retrieved successfully",
      financeTransactionListResponseSchema,
    ),
    400: errorResponse("userId is not a UUID, a filter is invalid, or from is after to"),
    401: unauthorized,
    403: forbidden,
    404: errorResponse("Wallet not found for user"),
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/payouts",
  summary: "List payouts",
  description:
    "Every driver's payouts, oldest first, with the driver and where the money goes; status=pending is the approval queue. Needs finance: read.",
  request: { query: listFinancePayoutsQuerySchema },
  responses: {
    200: successResponse("Payouts retrieved successfully", financePayoutListResponseSchema),
    400: errorResponse("A filter is invalid, or from is after to"),
    401: unauthorized,
    403: forbidden,
  },
});

registry.registerPath({
  ...common,
  method: "get",
  path: "/admin/finance/gateway-balances",
  summary: "Get our balances at the payment gateway",
  description:
    "Our own money at the gateway in use. Hubtel keeps what payments bring in apart from what withdrawals are paid from: when the second runs out, every withdrawal fails. `balances` is null for a gateway with one balance (Paystack). Needs finance: read.",
  responses: {
    200: successResponse("Gateway balances retrieved successfully", gatewayBalancesResponseSchema),
    401: unauthorized,
    403: forbidden,
    429: errorResponse("Too many requests"),
    502: errorResponse(
      "The gateway couldn't be asked",
      "Couldn't read the balances at Hubtel, try again",
    ),
  },
});

registry.registerPath({
  ...common,
  method: "post",
  path: "/admin/finance/gateway-transfers",
  summary: "Move money to pay withdrawals from",
  description:
    "Moves collected money to the gateway balance withdrawals are paid from. On a 502 the money may have moved: read the balances before trying again. Needs finance: update.",
  request: { body: { content: { "application/json": { schema: moveGatewayMoneySchema } } } },
  responses: {
    201: successResponse("Money moved successfully", gatewayTransferResponseSchema),
    400: errorResponse("The amount isn't positive, or has more than 2 decimal places"),
    401: unauthorized,
    403: errorResponse(
      "Missing permission: update on finance",
      "Missing permission: update on finance",
    ),
    409: errorResponse(
      "The gateway refused, or keeps everything in one balance",
      "Paystack keeps everything in one balance: there's nothing to move",
    ),
    429: errorResponse("Too many requests"),
    502: errorResponse(
      "No clear answer from the gateway",
      "Hubtel gave no clear answer. Look at both balances before trying again: the money may have moved",
    ),
  },
});
