import type { IncomingHttpHeaders } from "node:http";
import { BANKS, findBank, type Bank } from "../config/banks.js";
import type { PaymentWay, PayingInput } from "../schemas/payment.schema.js";
import { paymentMethodModel } from "../models/paymentMethod.model.js";
import type { User } from "../models/user.model.js";
import { createLogger } from "../config/logger.js";
import { AppError } from "../utils/AppError.js";
import { isGhanaNumber, isOwnNumber } from "../utils/paymentDetails.js";
import { hubtelProvider } from "./hubtel.service.js";
import { paystackProvider } from "./paystack.service.js";

export interface StartPaymentInput {
  // Ours, unique per payment; the provider reports back with it.
  reference: string;
  amountPesewas: number;
  payer: { userId: string; email: string | null };
  metadata?: Record<string, unknown>;
  // One of the gateway's own options.
  method: PaymentWay;
  // Where a prompt goes (phoneToPrompt).
  phone?: PayerPhone;
}

export interface PayerPhone {
  // International, with the plus.
  number: string;
  network: string;
}

// A way to pay that a gateway offers, as apps show it.
export interface PaymentOption {
  method: PaymentWay;
  title: string;
  description: string;
  // What the app must send besides method.
  fields: string[];
}

export interface StartedPayment {
  // The provider's hosted page the payer completes the payment on; null when they approve it on their phone instead.
  checkoutUrl: string | null;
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
  // pending: the gateway has it and is working on it. notFound: it has no such transfer (yet), so one still not found
  // a day later was never sent. unknown: it can't tell us anything, not even that.
  status: "success" | "failed" | "pending" | "notFound" | "unknown";
  // Why it failed, in the gateway's words.
  reason?: string;
}

// A person's account, as saved on their payment method.
export type AccountToLookUp = Pick<StartTransferInput["recipient"], "type" | "details">;

// For a gateway that keeps the money coming in apart from the money going out.
export interface GatewayBalances {
  collectedPesewas: number;
  // What withdrawals are paid from, fees included.
  forWithdrawalsPesewas: number;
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
  // The ways to pay it offers, in the order apps show them.
  options: PaymentOption[];
  // Throws 503 when its keys are missing, so callers can refuse before recording anything.
  assertConfigured(): void;
  // Throws only when it can't be paid any more. One that may have reached the payer counts as started.
  startPayment(input: StartPaymentInput): Promise<StartedPayment>;
  // Asks the gateway itself: the only thing that ever credits a wallet.
  checkPayment(reference: string): Promise<PaymentCheck>;
  // Sends money out. Answers failed only when it's certain nothing was sent; throws when it can't tell.
  startTransfer(input: StartTransferInput): Promise<TransferCheck>;
  checkTransfer(reference: string): Promise<TransferCheck>;
  // Below: only gateways that can.
  // The name an account is registered to; null when the gateway doesn't know.
  lookUpName?(account: AccountToLookUp): Promise<string | null>;
  getBalances?(): Promise<GatewayBalances>;
  // Moves collected money to where withdrawals are paid from. Answers like startTransfer.
  moveToWithdrawals?(input: { reference: string; amountPesewas: number }): Promise<TransferCheck>;
  // Refuses a forged call (401) or a malformed one (400), then returns our reference for the payment or transfer to
  // check, or undefined for an event that doesn't matter. The event's own status and amount are never trusted.
  readWebhook(webhook: PaymentWebhook): string | undefined;
}

const logger = createLogger("app");

// A Map, not an object: names also come from the webhook URL, where "constructor" must not match anything.
const providers = new Map<string, PaymentProvider>([
  ["paystack", paystackProvider],
  ["hubtel", hubtelProvider],
]);

export function findPaymentProvider(name: string | null): PaymentProvider | undefined {
  return name === null ? undefined : providers.get(name);
}

// The only place that reads PAYMENT_PROVIDER.
function activeName(): string {
  return (process.env.PAYMENT_PROVIDER || "paystack").toLowerCase();
}

// The gateway new payments start on: PAYMENT_PROVIDER (default paystack), read per call. Payments already started
// stay with the gateway recorded on their transaction, so switching never strands one.
export function activePaymentProvider(): { name: string; provider: PaymentProvider } {
  const name = activeName();
  const provider = providers.get(name);
  if (!provider) {
    throw Object.assign(AppError.serviceUnavailable("Payments are not configured"), {
      cause: new Error(`Unknown PAYMENT_PROVIDER "${name}"`),
    });
  }
  provider.assertConfigured();
  return { name, provider };
}

// The same, for someone paying this way: refused before anything is recorded when the gateway doesn't offer it.
export function providerForPaying(method: PaymentWay) {
  const active = activePaymentProvider();
  if (!active.provider.options.some((option) => option.method === method)) {
    throw AppError.conflict("This way of paying isn't available right now");
  }
  return active;
}

// The phone a prompt goes to; undefined for a way to pay that needs none. Only ever the payer's own: the number they
// sign in with, or one they saved. Payment method checks are off, so a saved one can be anybody's: nothing here stops a
// payment request to a stranger, who would still have to approve it.
export async function phoneToPrompt(
  user: User,
  { method, paymentMethodId }: PayingInput,
): Promise<PayerPhone | undefined> {
  if (method !== "prompt") return undefined;
  if (!paymentMethodId) {
    throw AppError.badRequest("paymentMethodId: Choose the mobile money number to pay with");
  }
  const saved = await paymentMethodModel.findOwned(paymentMethodId, user.id);
  if (!saved) throw AppError.notFound(`Payment method not found: ${paymentMethodId}`);
  if (saved.type !== "mobile_money" || !isGhanaNumber(saved.metadata.phoneNumber)) {
    throw AppError.conflict("Only a Ghana mobile money number can be asked to pay");
  }
  // With the checks on, a matching name isn't enough here: people choose their own profile name, and could borrow a
  // stranger's.
  //   (saved.isVerified && !saved.verifiedByName) ||
  const mayUse =
    saved.isVerified || (saved.verificationStatus !== "failed" && isOwnNumber(saved, user));
  if (!mayUse) {
    throw AppError.conflict("This number can't be used to pay. Remove it and save it again");
  }
  return { number: String(saved.metadata.phoneNumber), network: String(saved.metadata.network) };
}

// The ways to pay right now: none while no gateway is set up.
export function paymentOptions(): PaymentOption[] {
  try {
    return activePaymentProvider().provider.options;
  } catch (err) {
    if (err instanceof AppError) return [];
    throw err;
  }
}

// The banks the active gateway can send money to.
export function payableBanks(): Bank[] {
  const name = activeName();
  return BANKS.filter((bank) => bank.codes[name]);
}

export function canPayBank(details: Record<string, unknown>): boolean {
  return !!findBank(details)?.codes[activeName()];
}

// Not used while payment method checks are off.
// Who an account is registered to, as far as the gateway in use can say. Never throws: without an answer staff decide,
// as they do on a gateway that can't look names up.
export async function registeredNameOf(account: AccountToLookUp): Promise<string | null> {
  try {
    return (await activePaymentProvider().provider.lookUpName?.(account)) ?? null;
  } catch (err) {
    logger.warn({ err }, "Couldn't look up an account's registered name");
    return null;
  }
}
