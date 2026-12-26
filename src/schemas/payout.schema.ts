import { z } from "zod";

export const PAYOUT_FREQUENCIES = ["daily", "weekly", "monthly"] as const;

export type PayoutFrequency = (typeof PAYOUT_FREQUENCIES)[number];

const isAutomatic = z
  .boolean()
  .meta({ description: "Pay out automatically once the threshold is reached" });
const minimumThreshold = z
  .number()
  .min(0)
  .max(1_000_000)
  .meta({ description: "GHS balance an automatic payout waits for", example: 50 });
const payoutFrequency = z.enum(PAYOUT_FREQUENCIES);

export const createPayoutMethodSchema = z.strictObject({
  paymentMethodId: z.uuid().meta({
    description: "A verified mobile money or bank account of yours",
  }),
  isAutomatic: isAutomatic.default(false),
  minimumThreshold: minimumThreshold.default(0),
  payoutFrequency: payoutFrequency.default("daily"),
});

export type CreatePayoutMethodInput = z.infer<typeof createPayoutMethodSchema>;

export const updatePayoutMethodSchema = z
  .strictObject({
    isAutomatic: isAutomatic.optional(),
    minimumThreshold: minimumThreshold.optional(),
    payoutFrequency: payoutFrequency.optional(),
    isPrimary: z.literal(true).optional().meta({ description: "Make this the default" }),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one field to update",
  });

export type UpdatePayoutMethodInput = z.infer<typeof updatePayoutMethodSchema>;

export const payoutMethodParamsSchema = z.object({
  id: z.uuid(),
});

export const payoutParamsSchema = z.object({
  id: z.uuid().meta({ description: "The payout's id" }),
});

export const adminListPayoutMethodsQuerySchema = z.object({
  driverId: z.uuid().optional(),
  isAutomatic: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type AdminListPayoutMethodsQuery = z.infer<typeof adminListPayoutMethodsQuerySchema>;

export const PAYOUT_STATUSES = [
  "pending",
  "approved",
  "paid",
  "rejected",
  "failed",
  "cancelled",
] as const;

export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const payoutStatusSchema = z.enum(PAYOUT_STATUSES).meta({
  description:
    "pending: waiting for staff (its owner can still cancel); approved: being sent; paid: the money was sent; rejected / failed: it didn't go out and the amount is back in the wallet; cancelled: its owner cancelled it and the amount is back in the wallet",
  example: "pending",
});

const withdrawalAmount = z
  .number()
  .positive()
  .refine((amount) => Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6, {
    message: "Amount must have at most 2 decimal places",
  });

export const requestPayoutSchema = z.strictObject({
  amount: withdrawalAmount.meta({
    description:
      "GHS to withdraw, at most 2 decimal places: at least the wallet.minWithdrawal setting and the payout method's minimumThreshold, and at most your available balance. The fee comes out of it, so you receive amount - fee",
    example: 100,
  }),
  payoutMethodId: z
    .uuid()
    .meta({ description: "One of your payout methods, on a verified payment method" }),
});

export type RequestPayoutInput = z.infer<typeof requestPayoutSchema>;

export const requestWithdrawalSchema = z.strictObject({
  amount: withdrawalAmount.meta({
    description:
      "GHS to take out of the wallet, at most 2 decimal places. The fee comes out of it, so you receive amount - fee",
    example: 50,
  }),
  paymentMethodId: z.uuid().meta({
    description:
      "One of your saved mobile money or bank accounts that canWithdraw (GET /riders/me/withdrawals/options)",
  }),
});

export type RequestWithdrawalInput = z.infer<typeof requestWithdrawalSchema>;

export const markPayoutNotSentSchema = z.strictObject({
  reason: z.string().trim().min(3).max(300).meta({
    description: "How you know it was never sent. For staff only",
    example: "Not in Hubtel's transaction list, confirmed by their support",
  }),
});

export type MarkPayoutNotSentInput = z.infer<typeof markPayoutNotSentSchema>;

export const rejectPayoutSchema = z.strictObject({
  note: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .meta({ description: "Why, shown to the person", example: "The account name doesn't match" }),
});

export type RejectPayoutInput = z.infer<typeof rejectPayoutSchema>;

export const listPayoutsQuerySchema = z.object({
  status: payoutStatusSchema.optional(),
  page: z.coerce.number().int().min(1).default(1).meta({ description: "Page number, from 1" }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .meta({ description: "Payouts per page, 1-100 (default 20)" }),
});

export type ListPayoutsQuery = z.infer<typeof listPayoutsQuerySchema>;

// Responses (docs only — see CLAUDE.md "API docs").

export const payoutMethodResponseSchema = z.object({
  id: z.uuid(),
  driverUserId: z.uuid(),
  paymentMethodId: z.uuid(),
  isAutomatic: z.boolean(),
  minimumThreshold: z.number().meta({ example: 50 }),
  payoutFrequency: z.enum(PAYOUT_FREQUENCIES),
  isPrimary: z.boolean(),
  paymentMethod: z.object({
    type: z.enum(["card", "mobile_money", "bank_account"]),
    displayName: z.string().meta({ example: "MTN ****4567" }),
    verificationStatus: z.enum(["pending", "verified", "failed"]),
  }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const payoutMethodListResponseSchema = z.object({
  items: z.array(payoutMethodResponseSchema),
});

export const payoutMethodPageResponseSchema = z.object({
  items: z.array(payoutMethodResponseSchema),
  pagination: z.object({
    page: z.number().int(),
    limit: z.number().int(),
    totalItems: z.number().int(),
    totalPages: z.number().int(),
  }),
});

const accountDetailsSchema = z
  .union([
    z.object({ network: z.string(), phoneNumber: z.string() }),
    z.object({
      bankCode: z.string(),
      bankName: z.string(),
      accountName: z.string(),
      accountNumber: z.string(),
    }),
  ])
  .meta({
    description: "Numbers show only their last four digits",
    example: { network: "mtn", phoneNumber: "****4567" },
  });
const destinationTypeSchema = z.enum(["mobile_money", "bank_account"]);

export const withdrawalResponseSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  paymentMethodId: z
    .uuid()
    .nullable()
    .meta({ description: "null when the payment method was removed since" }),
  destination: z
    .object({
      type: destinationTypeSchema,
      displayName: z.string().meta({ example: "MTN ****4567" }),
      details: accountDetailsSchema,
    })
    .nullable()
    .meta({ description: "Where the money goes, as it was when asked for" }),
  amount: z.number().meta({ description: "GHS taken out of the wallet", example: 50 }),
  fee: z.number().meta({ description: "GHS of the amount kept for the transfer", example: 1 }),
  netAmount: z.number().meta({ description: "GHS that arrives: amount - fee", example: 49 }),
  status: payoutStatusSchema,
  transactionId: z.uuid().meta({ description: "The payout debit in your wallet transactions" }),
  decidedAt: z.iso
    .datetime()
    .nullable()
    .meta({ description: "When it was approved (by staff or automatically) or rejected" }),
  note: z.string().nullable().meta({ description: "Why it was rejected or failed" }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const payoutResponseSchema = withdrawalResponseSchema.extend({
  driverUserId: z.uuid().meta({ description: "Same as userId" }),
  payoutMethodId: z
    .uuid()
    .nullable()
    .meta({ description: "null when the payout method was removed since" }),
});

export const staffPayoutResponseSchema = withdrawalResponseSchema.extend({
  payoutMethodId: z.uuid().nullable().meta({ description: "Drivers only" }),
  decidedBy: z
    .uuid()
    .nullable()
    .meta({ description: "The admin who decided on it; null when it was sent automatically" }),
  provider: z
    .string()
    .nullable()
    .meta({ description: "The gateway it was sent through", example: "paystack" }),
  providerReference: z.string().nullable().meta({
    description: "The transfer's reference, to find it in the gateway's dashboard",
    example: "nfp3f9a1c0b7d2e4a6f8b1c2d3e",
  }),
  failureReason: z
    .string()
    .nullable()
    .meta({ description: "Why the transfer failed, in the gateway's words", example: null }),
});

export const withdrawalOptionsResponseSchema = z.object({
  availableBalance: z.number().meta({ description: "GHS that can be withdrawn now", example: 80 }),
  minimumAmount: z.number().meta({ example: 5 }),
  automaticLimit: z.number().meta({
    description: "GHS in 24 hours sent straight away; more than this waits for staff",
    example: 200,
  }),
  currency: z.string().meta({ example: "GHS" }),
  destinations: z.array(
    z.object({
      paymentMethodId: z.uuid(),
      type: destinationTypeSchema,
      displayName: z.string().meta({ example: "MTN ****4567" }),
      details: accountDetailsSchema,
      fee: z.number().meta({ description: "GHS taken from the amount", example: 1 }),
      canWithdraw: z.boolean(),
      reason: z
        .string()
        .nullable()
        .meta({ description: "Why money can't go there yet, to show as it is", example: null }),
    }),
  ),
});

export const payoutPageResponseSchema = z.object({
  items: z.array(payoutResponseSchema).meta({ description: "This page's payouts, newest first" }),
  pagination: z.object({
    page: z.number().int(),
    limit: z.number().int(),
    totalItems: z.number().int(),
    totalPages: z.number().int(),
  }),
});

export const withdrawalPageResponseSchema = payoutPageResponseSchema.extend({
  items: z
    .array(withdrawalResponseSchema)
    .meta({ description: "This page's withdrawals, newest first" }),
});
