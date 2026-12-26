import { z } from "zod";

// page: the gateway's own page, opened in the app. prompt: a request to approve on the payer's phone.
export const PAYMENT_WAYS = ["page", "prompt"] as const;

export type PaymentWay = (typeof PAYMENT_WAYS)[number];

export const paymentWaySchema = z.enum(PAYMENT_WAYS).default("page").meta({
  description:
    "How to pay, one of the methods GET /payment-options lists. Left out, it's page: the gateway's own page",
  example: "page",
});

// What POST /wallet/topup and POST /trip-payments take about how it's paid. Which of them a method needs is in its
// fields (GET /payment-options), and checked by phoneToPrompt.
export const payingFields = {
  method: paymentWaySchema,
  paymentMethodId: z.uuid().optional().meta({
    description:
      "For prompt: your saved mobile money number to send the request to. It must be the number you sign in with, or one staff verified",
  }),
};

export interface PayingInput {
  method: PaymentWay;
  paymentMethodId?: string;
}

// Responses (docs only).

export const paymentOptionsResponseSchema = z.object({
  items: z
    .array(
      z.object({
        method: z.enum(PAYMENT_WAYS).meta({
          description:
            "Send it as method. page: open the returned authorizationUrl; prompt: the payer approves on their phone",
          example: "page",
        }),
        title: z.string().meta({ example: "Mobile money or card" }),
        description: z.string().meta({ example: "Pay on Paystack's secure page" }),
        fields: z.array(z.string()).meta({
          description: "What else to send with method; empty when nothing",
          example: ["paymentMethodId"],
        }),
      }),
    )
    .meta({ description: "In the order to show them. Empty when payments are switched off" }),
});

export const bankListResponseSchema = z.object({
  items: z.array(
    z.object({
      code: z.string().meta({ description: "Send it as bankCode", example: "040100" }),
      name: z.string().meta({ example: "GCB Bank" }),
    }),
  ),
});
