import { Router } from "express";
import { authenticate } from "../middlewares/authenticate.js";
import { paymentListIpLimit } from "../middlewares/rateLimit.js";
import {
  listBanks,
  listPaymentOptions,
  showPaymentReturn,
} from "../controllers/payment.controller.js";

export const paymentRouter = Router();

// authenticate only: the same for everyone, and nothing personal.
paymentRouter.get("/payment-options", paymentListIpLimit, authenticate, listPaymentOptions);
paymentRouter.get("/banks", paymentListIpLimit, authenticate, listBanks);

// Public: a gateway's page sends the payer's browser here when they're done. The same for everyone, and it decides nothing.
paymentRouter.get("/payments/return", showPaymentReturn);
