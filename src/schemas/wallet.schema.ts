import { z } from "zod";
import { PAYMENT_WAYS, payingFields } from "./payment.schema.js";

export const TRANSACTION_TYPES = [
  "topup",
  "tripCharge",
  "waitCharge",
  "driverEarning",
  "refund",
  "tip",
  "platformFee",
  "payout",
  "adjustmentCredit",
  "adjustmentDebit",
] as const;
export const TRANSACTION_DIRECTIONS = ["credit", "debit"] as const;
export const TRANSACTION_STATUSES = ["pending", "success", "failed"] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];
export type TransactionDirection = (typeof TRANSACTION_DIRECTIONS)[number];
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export const transactionTypeSchema = z.enum(TRANSACTION_TYPES).meta({
  description:
    "topup: money added through a payment gateway; tripCharge / waitCharge: a trip's fare and wait time; driverEarning: a driver's share of a trip; refund: money returned; tip: a rider's tip to a driver (a debit on the rider's wallet and a credit on the driver's); platformFee: the platform's cut of a trip (platform account only); payout: money withdrawn to a rider's or driver's own account; adjustmentCredit / adjustmentDebit: a correction made by an admin, or a withdrawal the bank sent back",
  example: "topup",
});

export const transactionStatusSchema = z.enum(TRANSACTION_STATUSES).meta({
  description:
    "pending: not settled yet (a top-up waiting for the payment gateway, a driver's earning or tip on hold, or a payout waiting to be paid); success: the wallet balance changed; failed: the payment didn't go through, nothing changed",
  example: "success",
});

export const moneySchema = z.number().meta({ description: "Amount in GHS", example: 50 });

export const topUpSchema = z.object({
  amount: z
    .number()
    .positive()
    .refine((amount) => Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6, {
      message: "Amount must have at most 2 decimal places",
    })
    .meta({
      description:
        "GHS to add, at most 2 decimal places, within the wallet.minTopUp and wallet.maxTopUp settings",
      example: 50,
    }),
  ...payingFields,
});

export type TopUpInput = z.infer<typeof topUpSchema>;

export const topUpReferenceParamsSchema = z.object({
  reference: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .meta({ description: "The top-up's reference", example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
});

export const listTransactionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1).meta({ description: "Page number, from 1" }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .meta({ description: "Transactions per page, 1-100 (default 20)" }),
  type: transactionTypeSchema.optional(),
  status: transactionStatusSchema.optional(),
});

export type ListTransactionsQuery = z.infer<typeof listTransactionsQuerySchema>;

export const webhookParamsSchema = z.object({
  provider: z.string().meta({ description: "The payment gateway calling", example: "paystack" }),
});

// Only what the webhook reads; Paystack sends much more, which is let through untouched.
export const paystackEventSchema = z.looseObject({
  event: z.string().meta({ example: "charge.success" }),
  data: z.looseObject({
    reference: z.string().optional().meta({ example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
  }),
});

// Only what the callback reads. The same for payments and withdrawals; Hubtel sends more, which is let through untouched.
export const hubtelCallbackSchema = z.looseObject({
  ResponseCode: z.string().meta({ example: "0000" }),
  Data: z.looseObject({
    ClientReference: z.string().min(1).max(100).meta({ example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
  }),
});

export const walletResponseSchema = z.object({
  balance: moneySchema.meta({ description: "Money in the wallet, in GHS", example: 120.5 }),
  heldAmount: moneySchema.meta({
    description:
      "Part of the balance reserved for trips that are accepted, or already paid for directly, and haven't been charged yet",
    example: 20,
  }),
  availableBalance: moneySchema.meta({
    description: "What can be spent: balance minus heldAmount (never negative)",
    example: 100.5,
  }),
  pendingBalance: moneySchema.meta({
    description:
      "Driver earnings and tips still on hold (finance.earningsHoldHours): not in balance and not withdrawable until released",
    example: 45,
  }),
  status: z.enum(["active", "frozen"]).meta({
    description:
      "frozen: an admin froze the wallet; money still comes in and held credits still release, but nothing goes out (423)",
    example: "active",
  }),
  nextReleaseAt: z.iso.datetime().nullable().meta({
    description: "When the earliest held credit is due for release; null when nothing is on hold",
  }),
  currency: z.literal("GHS"),
  topUp: z
    .object({
      minimumAmount: moneySchema.meta({ example: 5 }),
      maximumAmount: moneySchema.meta({ example: 5000 }),
    })
    .meta({ description: "The least and most that can be added at once" }),
  withdrawal: z
    .object({
      minimumAmount: moneySchema.meta({ example: 5 }),
      automaticLimit: moneySchema.meta({
        description: "Sent straight away up to this much in 24 hours; more waits for staff",
        example: 200,
      }),
      fees: z
        .object({
          mobileMoney: moneySchema.meta({ example: 1 }),
          bankAccount: moneySchema.meta({ example: 8 }),
        })
        .meta({ description: "Taken out of the amount withdrawn" }),
    })
    .meta({ description: "Limits and fees for a rider's withdrawal or a driver's payout" }),
});

export const transactionResponseSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  type: transactionTypeSchema,
  direction: z.enum(TRANSACTION_DIRECTIONS).meta({
    description: "credit adds to the balance, debit takes from it",
    example: "credit",
  }),
  amount: moneySchema,
  currency: z.string().meta({ example: "GHS" }),
  status: transactionStatusSchema,
  provider: z.string().nullable().meta({
    description: "The payment gateway a top-up was started on",
    example: "paystack",
  }),
  providerReference: z.string().nullable().meta({
    description: "The payment provider's reference (a top-up's reference)",
    example: "nf3f9a1c0b7d2e4a6f8b1c2d3e",
  }),
  tripId: z.uuid().nullable().meta({ description: "The trip it belongs to, for trip money" }),
  balanceAfter: z.number().nullable().meta({
    description: "The wallet balance right after this transaction; null until it succeeds",
    example: 170.5,
  }),
  metadata: z.record(z.string(), z.unknown()).nullable().meta({
    description:
      "Extra detail, e.g. failureReason when a top-up failed, or tripIds when a top-up is a direct payment for trips",
  }),
  availableAt: z.iso.datetime().nullable().meta({
    description:
      "For a held driver earning or tip: when it's released into the balance; null otherwise",
  }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const topUpCheckResponseSchema = transactionResponseSchema.extend({
  declined: z.boolean().meta({
    description:
      "The last attempt was refused. The top-up stays pending, since a gateway's page can still be paid, but the app can say so and offer to start again",
    example: false,
  }),
});

export const transactionListResponseSchema = z.object({
  items: z
    .array(transactionResponseSchema)
    .meta({ description: "This page's transactions, newest first" }),
  pagination: z.object({
    page: z.number().int(),
    limit: z.number().int(),
    totalItems: z.number().int(),
    totalPages: z.number().int(),
  }),
});

export const topUpResponseSchema = z.object({
  reference: z.string().meta({ example: "nf3f9a1c0b7d2e4a6f8b1c2d3e" }),
  method: z.enum(PAYMENT_WAYS).meta({ description: "How it's being paid", example: "page" }),
  authorizationUrl: z.url().nullable().meta({
    description:
      "The payment gateway's checkout page to open for the rider; null for a prompt, which they approve on their phone",
    example: "https://checkout.paystack.com/0peioxfhpn",
  }),
  accessCode: z.string().nullable().meta({
    description:
      "For the gateway's mobile SDK instead of the URL (Paystack); null when the gateway has none",
    example: "0peioxfhpn",
  }),
  amount: moneySchema,
  currency: z.literal("GHS"),
});
