import { errorResponse, rateLimitedResponse, registry, successResponse } from "./registry.js";
import { bankListResponseSchema, paymentOptionsResponseSchema } from "../schemas/payment.schema.js";

const TAGS = ["Driver - Payment Methods", "Rider - Payment Methods"];
const unauthorized = errorResponse("Missing or invalid access token");

registry.registerPath({
  method: "get",
  path: "/payment-options",
  tags: TAGS,
  summary: "List the ways to pay right now (any signed-in user)",
  description:
    "What the payment gateway in use can do, for POST /wallet/topup and POST /trip-payments. The gateway is the server's choice and can change: show exactly these, in this order, and never a gateway's name of your own. Paying from the wallet isn't listed, as it needs no gateway. Skip a method your app doesn't know.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: successResponse("Payment options retrieved successfully", paymentOptionsResponseSchema),
    401: unauthorized,
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/banks",
  tags: TAGS,
  summary: "List the banks money can be sent to (any signed-in user)",
  description:
    "The Ghana banks the payment gateway in use can pay, by name. Show these when someone saves a bank account, and send the chosen code as bankCode to POST /payment-methods. A code keeps its meaning when the gateway changes.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: successResponse("Banks retrieved successfully", bankListResponseSchema),
    401: unauthorized,
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/payments/return",
  tags: ["System - Payments"],
  summary: "Page a payer lands on after a gateway's page (opened by a browser, not called by apps)",
  description:
    "A small web page saying they can go back to Nframa. Shown whether or not they paid: the result comes from the verify routes. An app showing the gateway's page can close it when it reaches this address.",
  responses: {
    200: {
      description: "The page",
      content: { "text/html": { schema: { type: "string" } } },
    },
  },
});
