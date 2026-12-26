import { createHmac, timingSafeEqual } from "node:crypto";
import { findBank } from "../config/banks.js";
import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { paystackEventSchema } from "../schemas/wallet.schema.js";
import { AppError } from "../utils/AppError.js";
import type {
  PaymentCheck,
  PaymentProvider,
  PaymentWebhook,
  StartedPayment,
  StartPaymentInput,
  StartTransferInput,
  TransferCheck,
} from "./payment.service.js";

const logger = createLogger("app");

interface PaystackResponse<T> {
  status: boolean;
  message?: string;
  data?: T;
}

// Paystack answered, and refused.
class PaystackError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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
  const res = await fetch(`${constants.providers.PAYSTACK.BASE_URL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${secretKey()}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(constants.providers.PAYSTACK.TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as PaystackResponse<T> | null;
  if (!res.ok || !body?.status || !body.data) {
    throw new PaystackError(
      res.status,
      `Paystack ${path} responded ${res.status}: ${body?.message ?? "no body"}`,
    );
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
        currency: constants.payments.CURRENCY,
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
  abandoned: "abandoned",
  // Waiting for the payer to do something, such as enter a code.
  ongoing: "abandoned",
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

// Paystack takes Ghana numbers in local form (0541234567) and calls Ghana's bank accounts "ghipss".
function recipientBody({ type, name, details }: StartTransferInput["recipient"]) {
  const account =
    type === "mobile_money"
      ? {
          type,
          account_number: String(details.phoneNumber).replace(/^\+233/, "0"),
          bank_code: constants.providers.PAYSTACK_NETWORK_CODES[String(details.network)],
        }
      : {
          type: "ghipss",
          account_number: details.accountNumber,
          bank_code: findBank(details)?.codes.paystack,
        };
  return { ...account, name, currency: constants.payments.CURRENCY };
}

// pending, otp, received and anything new are still open.
const FAILED_TRANSFER = new Set(["failed", "reversed", "abandoned", "rejected", "blocked"]);

function readTransfer(data: { status: string; reason?: string }, reference: string): TransferCheck {
  if (data.status === "success") return { status: "success" };
  if (FAILED_TRANSFER.has(data.status)) {
    return { status: "failed", reason: `Paystack reported the transfer as ${data.status}` };
  }
  // Transfers must have OTP turned off in the Paystack dashboard, or each one waits there for a person.
  if (data.status === "otp") logger.error({ reference }, "Paystack transfer is waiting for an OTP");
  return { status: "pending" };
}

async function checkTransfer(reference: string): Promise<TransferCheck> {
  try {
    const path = `/transfer/verify/${encodeURIComponent(reference)}`;
    return readTransfer(await call<{ status: string }>(path), reference);
  } catch (err) {
    if (err instanceof PaystackError && (err.status === 400 || err.status === 404)) {
      return { status: "notFound" };
    }
    throw err;
  }
}

async function startTransfer(input: StartTransferInput): Promise<TransferCheck> {
  const { type, details } = input.recipient;
  if (type === "bank_account" && !findBank(details)?.codes.paystack) {
    return { status: "failed", reason: "Paystack can't pay this bank" };
  }

  let recipient: string;
  try {
    const data = await call<{ recipient_code: string }>("/transferrecipient", {
      method: "POST",
      body: JSON.stringify(recipientBody(input.recipient)),
    });
    recipient = data.recipient_code;
  } catch (err) {
    // Only the recipient was being saved: no money has moved, whatever went wrong.
    return { status: "failed", reason: (err as Error).message };
  }

  try {
    const data = await call<{ status: string }>("/transfer", {
      method: "POST",
      body: JSON.stringify({
        source: "balance",
        amount: input.amountPesewas,
        currency: constants.payments.CURRENCY,
        recipient,
        reference: input.reference,
        reason: input.reason,
      }),
    });
    return readTransfer(data, input.reference);
  } catch (err) {
    // A 4xx is Paystack refusing (its balance is too low, transfers aren't enabled). Anything else may have gone through.
    if (!(err instanceof PaystackError && err.status >= 400 && err.status < 500)) throw err;
    const check = await checkTransfer(input.reference);
    return check.status === "notFound" ? { status: "failed", reason: err.message } : check;
  }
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
  const { event: name, data } = event.data;
  return /^(charge\.success|transfer\.(success|failed|reversed))$/.test(name)
    ? data.reference
    : undefined;
}

export const paystackProvider: PaymentProvider = {
  label: "Paystack",
  options: [
    {
      method: "page",
      title: "Mobile money or card",
      description: "Pay on Paystack's secure page",
      fields: [],
    },
  ],
  assertConfigured: () => void secretKey(),
  startPayment,
  checkPayment,
  startTransfer,
  checkTransfer,
  readWebhook,
};
