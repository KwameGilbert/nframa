import type { IncomingHttpHeaders } from "node:http";
import { AppError } from "../utils/AppError.js";
import { paystackProvider } from "./paystack.service.js";

export interface StartPaymentInput {
  // Ours, unique per payment; the provider reports back with it.
  reference: string;
  amountPesewas: number;
  payer: { userId: string; email: string | null };
  metadata?: Record<string, unknown>;
}

export interface StartedPayment {
  // The provider's hosted page the payer completes the payment on.
  checkoutUrl: string;
  // For a provider's own mobile SDK; null when it has none.
  accessCode: string | null;
}

export interface PaymentCheck {
  // success and reversed are final. declined is the last attempt failing: the payer can still retry on the same page
  // and succeed, so it never fails the transaction. abandoned is the payer not having finished, which they still can.
  // pending is the gateway still working on it.
  status: "success" | "reversed" | "declined" | "abandoned" | "pending";
  amountPesewas: number;
  currency: string;
}

// Money going out, to a person's mobile money or bank account.
export interface StartTransferInput {
  // Ours, unique per transfer. Never reused: it's what stops a transfer being paid twice.
  reference: string;
  amountPesewas: number;
  recipient: {
    type: "mobile_money" | "bank_account";
    name: string;
    // The payment method's saved details (network and phoneNumber, or bankCode and accountNumber).
    details: Record<string, unknown>;
  };
  reason: string;
}

export interface TransferCheck {
  // success and failed are final, except that a success can turn into failed when the bank sends the money back.
  // notFound: the gateway has no such transfer (yet).
  status: "success" | "failed" | "pending" | "notFound";
  // Why it failed, in the gateway's words.
  reason?: string;
}

export interface PaymentWebhook {
  rawBody?: Buffer;
  headers: IncomingHttpHeaders;
  body: unknown;
}

// Each payment gateway (one file per gateway, like paystack.service.ts) implements this and is added to `providers`;
// nothing else in the app knows which gateways exist.
export interface PaymentProvider {
  // What people see in messages and logs.
  label: string;
  // Throws 503 when its keys are missing, so callers can refuse before recording anything.
  assertConfigured(): void;
  startPayment(input: StartPaymentInput): Promise<StartedPayment>;
  // Asks the gateway itself: the only thing that ever credits a wallet.
  checkPayment(reference: string): Promise<PaymentCheck>;
  // Sends money out. Answers failed only when it's certain nothing was sent; throws when it can't tell.
  startTransfer(input: StartTransferInput): Promise<TransferCheck>;
  checkTransfer(reference: string): Promise<TransferCheck>;
  // Refuses a forged call (401) or a malformed one (400), then returns our reference for the payment or transfer to
  // check, or undefined for an event that doesn't matter. The event's own status and amount are never trusted.
  readWebhook(webhook: PaymentWebhook): string | undefined;
}

// A Map, not an object: names also come from the webhook URL, where "constructor" must not match anything.
const providers = new Map<string, PaymentProvider>([["paystack", paystackProvider]]);

export function findPaymentProvider(name: string | null): PaymentProvider | undefined {
  return name === null ? undefined : providers.get(name);
}

// The gateway new payments start on: PAYMENT_PROVIDER (default paystack), read per call. Payments already started
// stay with the gateway recorded on their transaction, so switching never strands one.
export function activePaymentProvider(): { name: string; provider: PaymentProvider } {
  const name = (process.env.PAYMENT_PROVIDER || "paystack").toLowerCase();
  const provider = providers.get(name);
  if (!provider) {
    throw Object.assign(AppError.serviceUnavailable("Payments are not configured"), {
      cause: new Error(`Unknown PAYMENT_PROVIDER "${name}"`),
    });
  }
  provider.assertConfigured();
  return { name, provider };
}
