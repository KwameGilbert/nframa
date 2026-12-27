import { z } from "zod";
import { errorResponse, rateLimitedResponse, registry, successResponse } from "./registry.js";
import {
  hubtelCallbackSchema,
  listTransactionsQuerySchema,
  paystackEventSchema,
  topUpReferenceParamsSchema,
  topUpResponseSchema,
  topUpSchema,
  transactionListResponseSchema,
  topUpCheckResponseSchema,
  walletResponseSchema,
} from "../schemas/wallet.schema.js";

const unauthorized = errorResponse("Missing or invalid access token");

registry.registerPath({
  method: "get",
  path: "/wallet",
  tags: ["Driver - Wallet", "Rider - Wallet"],
  summary: "Get my wallet balance (any signed-in user)",
  description:
    "The caller's own wallet. heldAmount is money reserved for trips that are accepted, or already paid for directly, and haven't been charged yet; availableBalance (balance - heldAmount) is what can be spent. For a driver, pendingBalance is earnings and tips still on hold (finance.earningsHoldHours, default 24h); they move into balance shortly after nextReleaseAt. status is frozen when an admin froze the wallet: money still comes in, nothing goes out (423). An account that has never had money moved has a zero, active wallet. topUp and withdrawal carry the limits and fees staff set: show these, never fixed numbers.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: successResponse("Wallet retrieved successfully", walletResponseSchema),
    401: unauthorized,
  },
});

registry.registerPath({
  method: "get",
  path: "/wallet/transactions",
  tags: ["Driver - Wallet", "Rider - Wallet"],
  summary: "List my wallet transactions (any signed-in user)",
  description:
    "The caller's own transactions, newest first, including pending and failed top-ups. Successful ones carry balanceAfter.",
  security: [{ bearerAuth: [] }],
  request: { query: listTransactionsQuerySchema },
  responses: {
    200: successResponse("Transactions retrieved successfully", transactionListResponseSchema),
    400: errorResponse("Invalid page, limit, type or status"),
    401: unauthorized,
  },
});

registry.registerPath({
  method: "post",
  path: "/wallet/topup",
  tags: ["Driver - Wallet", "Rider - Wallet"],
  summary: "Start a wallet top-up (any signed-in user)",
  description:
    "Records a pending top-up and returns the payment gateway's checkout to send the rider to (authorizationUrl, or accessCode for the gateway's mobile SDK when it has one). The gateway is the server's choice, so open whatever URL comes back; method picks one of the ways GET /payment-options lists. With prompt there is no page (authorizationUrl is null): the payer approves a request on the phone given as paymentMethodId, so show them that and call verify until it settles. The wallet is credited once the payment is confirmed — by the gateway's webhook, or by POST /wallet/topup/{reference}/verify after the redirect back. The amount must be within the wallet.minTopUp and wallet.maxTopUp settings.",
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: topUpSchema } } } },
  responses: {
    201: successResponse("Top-up started successfully", topUpResponseSchema),
    400: errorResponse(
      "Invalid amount, outside the top-up limits, or a prompt without paymentMethodId",
    ),
    401: unauthorized,
    404: errorResponse(
      "For prompt: not one of your payment methods",
      "Payment method not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "The gateway in use doesn't offer this method, or the request can't go to this number (not a Ghana mobile money number, or neither yours nor verified)",
      "This way of paying isn't available right now",
    ),
    429: rateLimitedResponse,
    502: errorResponse(
      "The payment gateway couldn't start the payment (the top-up is recorded as failed)",
      "Couldn't start the payment, try again",
    ),
    503: errorResponse("Payments are not configured", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "post",
  path: "/wallet/topup/{reference}/verify",
  tags: ["Driver - Wallet", "Rider - Wallet"],
  summary: "Confirm one of my top-ups with the payment gateway (any signed-in user)",
  description:
    "For the app to call when the rider returns from the checkout, in case the webhook is late. If the top-up is still pending, asks the gateway it was started on and credits the wallet when the payment succeeded for the recorded amount and currency (a mismatch, or a reversal, marks it failed). A declined or abandoned payment leaves it pending, since the rider can retry on the same checkout. Safe to call repeatedly: a top-up is credited once. Returns the transaction, which may still be pending, with declined true when the last attempt was refused. Has its own per-account rate limit, higher than for starting one.",
  security: [{ bearerAuth: [] }],
  request: { params: topUpReferenceParamsSchema },
  responses: {
    200: successResponse("Top-up retrieved successfully", topUpCheckResponseSchema),
    401: unauthorized,
    404: errorResponse(
      "No top-up of yours has this reference",
      "Top-up not found: nf9f3a1c5e7b2d4a6810c3e5f7",
    ),
    429: rateLimitedResponse,
    502: errorResponse(
      "Couldn't reach the payment gateway to check the payment",
      "Couldn't check the payment with Paystack, try again",
    ),
    503: errorResponse("Payments are not configured", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "post",
  path: "/webhooks/paystack",
  tags: ["System - Webhooks"],
  summary: "Paystack webhook (called by Paystack, not by apps)",
  description:
    "Paystack posts payment events here. Each payment gateway has its own /webhooks/{name} path; a name the server has no gateway for answers 404. No access token: the x-paystack-signature header (HMAC-SHA512 of the raw body with the Paystack secret key) must match, or the request is refused with no effect. On charge.success for a pending top-up, the payment is re-checked with Paystack (the event's own amount is never trusted) and the wallet credited once, however many times the event is delivered. When the payment was for trips (POST /trip-payments), they become requests in the same call. On transfer.success, transfer.failed or transfer.reversed, the withdrawal with that reference is re-checked with Paystack and marked paid, or failed with the money back in the wallet. Every correctly signed event gets 200, including ones for unknown references or other event types, so Paystack stops retrying.",
  request: {
    headers: z.object({
      "x-paystack-signature": z.string().meta({
        description: "Hex HMAC-SHA512 of the raw request body, keyed with the secret key",
      }),
    }),
    body: { content: { "application/json": { schema: paystackEventSchema } } },
  },
  responses: {
    200: successResponse("Webhook handled"),
    400: errorResponse("Signed, but not a Paystack event body", "Not a Paystack event"),
    401: errorResponse("Invalid webhook signature", "Invalid webhook signature"),
    502: errorResponse(
      "Couldn't reach Paystack to check the payment (Paystack will retry)",
      "Couldn't check the payment with Paystack, try again",
    ),
    503: errorResponse("Payments are not configured", "Payments are not configured"),
  },
});

registry.registerPath({
  method: "post",
  path: "/webhooks/hubtel",
  tags: ["System - Webhooks"],
  summary: "Hubtel callback (called by Hubtel, not by apps)",
  description:
    "Hubtel posts the result of payments and withdrawals here; the server gives it this address with every request, so nothing needs setting up at Hubtel. Hubtel doesn't sign its callbacks, so one is only a hint: the server looks our reference up, asks Hubtel itself, and only that answer moves money, once, however many callbacks come. A made-up callback does nothing, and one for a reference we don't have is ignored without asking Hubtel. One saying a payment was refused only changes what the payer is told: the payment stays open.",
  request: { body: { content: { "application/json": { schema: hubtelCallbackSchema } } } },
  responses: {
    200: successResponse("Webhook handled"),
    400: errorResponse("Not a Hubtel callback body", "Not a Hubtel callback"),
    502: errorResponse(
      "Couldn't reach Hubtel to check it (the server tries again by itself)",
      "Couldn't check the payment with Hubtel, try again",
    ),
  },
});
