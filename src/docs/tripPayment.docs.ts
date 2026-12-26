import { errorResponse, rateLimitedResponse, registry, successResponse } from "./registry.js";
import {
  startedTripPaymentSchema,
  startTripPaymentSchema,
  tripPaymentParamsSchema,
  tripPaymentStatusSchema,
} from "../schemas/tripPayment.schema.js";

const TAGS = ["Rider - Trips"];
const unauthorized = errorResponse("Missing or invalid access token");
const ridersOnly = errorResponse("The caller isn't a rider", "Only riders can pay for trips");
const paymentNotFound = errorResponse(
  "No trip payment of yours has this reference",
  "Trip payment not found: nf9f3a1c5e7b2d4a6810c3e5f7",
);
const notConfigured = errorResponse("Payments are not configured", "Payments are not configured");

registry.registerPath({
  method: "post",
  path: "/trip-payments",
  tags: TAGS,
  summary: "Pay for trips directly, through the payment gateway (riders)",
  description: [
    "One payment for one or more of the caller's awaiting_payment trips (created by POST /trips with paymentMethod mobile_money). method picks one of the ways GET /payment-options lists. Open authorizationUrl for the rider (null for prompt: they approve a request on the phone given as paymentMethodId), then call POST /trip-payments/{reference}/verify when they come back. If an attempt fails, start another; each one gives the trips trips.paymentExpiryMinutes more, never past their pickup.",
    "",
    "Once paid, each trip's total is held in the rider's wallet and the driver gets the request; the rider gets a trip:paid socket event. If a trip can't go ahead (paid too late, the driver went offline, the seats filled up, or two attempts both went through), or is later declined, expired or cancelled, its money stays in the wallet.",
  ].join("\n"),
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: startTripPaymentSchema } } } },
  responses: {
    201: successResponse("Payment started successfully", startedTripPaymentSchema),
    400: errorResponse("Invalid body, or a prompt without paymentMethodId"),
    401: unauthorized,
    403: ridersOnly,
    404: errorResponse(
      "For prompt: not one of your payment methods",
      "Payment method not found: 5f0c9c1e-8d3a-4b7e-9a52-6a1f0f3b2c11",
    ),
    409: errorResponse(
      "A trip isn't yours, or is already paid, cancelled or expired; or the gateway in use doesn't offer this method, or the request can't go to this number",
      "Some of these trips are no longer waiting for payment",
    ),
    423: errorResponse("The wallet is frozen", "This wallet is frozen"),
    429: rateLimitedResponse,
    502: errorResponse(
      "The payment gateway couldn't start the payment",
      "Couldn't start the payment, try again",
    ),
    503: notConfigured,
  },
});

registry.registerPath({
  method: "post",
  path: "/trip-payments/{reference}/verify",
  tags: TAGS,
  summary: "Check a trip payment and confirm its trips (its rider)",
  description:
    "Asks the payment gateway how the payment went and, once it succeeded for the exact amount, turns its trips into requests. For the app to call when the rider comes back from the gateway's page; the gateway's webhook does the same on its own, so nothing is lost if the app closes. Safe to call repeatedly.",
  security: [{ bearerAuth: [] }],
  request: { params: tripPaymentParamsSchema },
  responses: {
    200: successResponse("Payment retrieved successfully", tripPaymentStatusSchema),
    401: unauthorized,
    403: ridersOnly,
    404: paymentNotFound,
    429: rateLimitedResponse,
    502: errorResponse(
      "Couldn't reach the payment gateway to check the payment",
      "Couldn't check the payment with Paystack, try again",
    ),
    503: notConfigured,
  },
});
