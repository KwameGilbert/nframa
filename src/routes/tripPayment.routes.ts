import { Router } from "express";
import { authenticate } from "../middlewares/authenticate.js";
import { tripPaymentCheckLimit, tripPaymentLimit } from "../middlewares/rateLimit.js";
import { validate } from "../middlewares/validate.js";
import { startPayment, verifyPayment } from "../controllers/tripPayment.controller.js";
import { startTripPaymentSchema, tripPaymentParamsSchema } from "../schemas/tripPayment.schema.js";

export const tripPaymentRouter = Router();

// Riders only, for their own trips and payments: the controller checks both.
tripPaymentRouter.post(
  "/trip-payments",
  authenticate,
  tripPaymentLimit,
  validate({ body: startTripPaymentSchema }),
  startPayment,
);

tripPaymentRouter.post(
  "/trip-payments/:reference/verify",
  authenticate,
  tripPaymentCheckLimit,
  validate({ params: tripPaymentParamsSchema }),
  verifyPayment,
);
