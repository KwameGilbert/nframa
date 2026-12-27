import { Router } from "express";
import { validate } from "../middlewares/validate.js";
import { authenticate } from "../middlewares/authenticate.js";
import { walletPaymentCheckLimit, walletPaymentLimit } from "../middlewares/rateLimit.js";
import {
  listTransactionsQuerySchema,
  topUpReferenceParamsSchema,
  topUpSchema,
  webhookParamsSchema,
} from "../schemas/wallet.schema.js";
import {
  getWallet,
  handlePaymentWebhook,
  listTransactions,
  startTopUp,
  verifyTopUp,
} from "../controllers/wallet.controller.js";

export const walletRouter = Router();

// authenticate only: every wallet route acts on the caller's own wallet, taken from the access token.
walletRouter.get("/wallet", authenticate, getWallet);

walletRouter.get(
  "/wallet/transactions",
  authenticate,
  validate({ query: listTransactionsQuerySchema }),
  listTransactions,
);

walletRouter.post(
  "/wallet/topup",
  authenticate,
  walletPaymentLimit,
  validate({ body: topUpSchema }),
  startTopUp,
);

walletRouter.post(
  "/wallet/topup/:reference/verify",
  authenticate,
  walletPaymentCheckLimit,
  validate({ params: topUpReferenceParamsSchema }),
  verifyTopUp,
);

// Called by payment gateways (/webhooks/paystack), so no access token and no body validation here: each gateway proves a call is
// its own over the raw body (readWebhook) before anything reads it.
walletRouter.post(
  "/webhooks/:provider",
  validate({ params: webhookParamsSchema }),
  handlePaymentWebhook,
);
