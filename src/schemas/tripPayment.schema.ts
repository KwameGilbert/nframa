import { z } from "zod";
import { PAYMENT_WAYS, paymentWaySchema } from "./payment.schema.js";
import { tripStatusSchema } from "./trip.schema.js";
import { moneySchema, topUpReferenceParamsSchema } from "./wallet.schema.js";

export const startTripPaymentSchema = z.object({
  tripIds: z
    .array(z.uuid())
    .min(1)
    .max(31)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "The same trip is listed twice",
    })
    .meta({
      description: "The caller's trips that are awaiting_payment, all paid for at once",
      example: ["3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34"],
    }),
  method: paymentWaySchema,
});

export type StartTripPaymentInput = z.infer<typeof startTripPaymentSchema>;

export const tripPaymentParamsSchema = topUpReferenceParamsSchema;

// Responses (docs only).

export const startedTripPaymentSchema = z.object({
  reference: z.string().meta({ example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
  method: z.enum(PAYMENT_WAYS).meta({ description: "How it's being paid", example: "page" }),
  authorizationUrl: z.url().nullable().meta({
    description:
      "The payment gateway's page to open for the rider; null for a prompt, which they approve on their phone",
    example: "https://checkout.paystack.com/0peioxfhpn",
  }),
  accessCode: z.string().nullable().meta({
    description: "For the gateway's mobile SDK instead of the URL; null when it has none",
    example: "0peioxfhpn",
  }),
  amount: moneySchema.meta({ description: "What the rider pays: the trips' totals together" }),
  currency: z.literal("GHS"),
  tripIds: z.array(z.uuid()),
});

export const tripPaymentStatusSchema = z.object({
  reference: z.string().meta({ example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
  status: z.enum(["pending", "declined", "success", "failed"]).meta({
    description:
      "pending: not paid yet, check again; declined: the last attempt was refused, start a new payment (or retry on the same page); success: paid; failed: it can't go through any more",
    example: "success",
  }),
  amount: moneySchema,
  currency: z.literal("GHS"),
  trips: z.array(z.object({ id: z.uuid(), status: tripStatusSchema })).meta({
    description:
      "Where each trip stands now. After a success one can still be cancelled or expired (the driver went offline, the seats filled up, it was paid too late): its money is then in the wallet",
  }),
});
