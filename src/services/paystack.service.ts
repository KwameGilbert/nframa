import { createHmac, timingSafeEqual } from "node:crypto";
import { paystackEventSchema } from "../schemas/wallet.schema.js";
import { AppError } from "../utils/AppError.js";
import { CURRENCY } from "../utils/money.js";
import type {
  PaymentCheck,
  PaymentProvider,
  PaymentWebhook,
  StartedPayment,
  StartPaymentInput,
} from "./payment.service.js";

const BASE_URL = "https://api.paystack.co";
const TIMEOUT_MS = 10_000;

interface PaystackResponse<T> {
  status: boolean;
  message?: string;
  data?: T;
}

// This is the only file that knows Paystack's API or its secret key.
function secretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) {
    throw AppError.serviceUnavailable("Payments are not configured");
  }
  return key;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${secretKey()}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as PaystackResponse<T> | null;
  if (!res.ok || !body?.status || !body.data) {
    throw new Error(`Paystack ${path} responded ${res.status}: ${body?.message ?? "no body"}`);
  }
  return body.data;
}

// Paystack requires an email; phone-only accounts get a stand-in on a domain that never receives mail.
function payerEmail({ userId, email }: StartPaymentInput["payer"]) {
  return email ?? `${userId}@${process.env.PAYSTACK_FALLBACK_EMAIL_DOMAIN || "example.com"}`;
}

async function startPayment(input: StartPaymentInput): Promise<StartedPayment> {
  const data = await call<{ authorization_url: string; access_code: string }>(
    "/transaction/initialize",
    {
      method: "POST",
      body: JSON.stringify({
        email: payerEmail(input.payer),
        amount: input.amountPesewas,
        currency: CURRENCY,
        reference: input.reference,
        callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined,
        metadata: input.metadata,
      }),
    },
  );
  return { checkoutUrl: data.authorization_url, accessCode: data.access_code };
}

// Paystack's "failed" and "abandoned" aren't final: the payer can retry on the same reference and succeed.
const CHECK_STATUSES: Record<string, PaymentCheck["status"]> = {
  success: "success",
  reversed: "reversed",
  failed: "declined",
};

async function checkPayment(reference: string): Promise<PaymentCheck> {
  const data = await call<{ status: string; amount: number; currency: string }>(
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );
  return {
    status: CHECK_STATUSES[data.status] ?? "pending",
    amountPesewas: data.amount,
    currency: data.currency,
  };
}

// Paystack signs each webhook with an HMAC-SHA512 of the raw body, keyed with the secret key.
function isSigned(rawBody: Buffer | undefined, signature: unknown): boolean {
  const key = secretKey();
  if (!rawBody || typeof signature !== "string") return false;

  const expected = Buffer.from(createHmac("sha512", key).update(rawBody).digest("hex"));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function readWebhook({ rawBody, headers, body }: PaymentWebhook): string | undefined {
  // First, so an unsigned request is refused before anything reads its body.
  if (!isSigned(rawBody, headers["x-paystack-signature"])) {
    throw AppError.unauthorized("Invalid webhook signature");
  }

  const event = paystackEventSchema.safeParse(body);
  if (!event.success) {
    throw AppError.badRequest("Not a Paystack event");
  }
  return event.data.event === "charge.success" ? event.data.data.reference : undefined;
}

export const paystackProvider: PaymentProvider = {
  label: "Paystack",
  assertConfigured: () => void secretKey(),
  startPayment,
  checkPayment,
  readWebhook,
};
