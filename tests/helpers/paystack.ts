import { createHmac } from "node:crypto";

// Paystack's API as the app sees it, answered in-process (tests/setup.ts routes the app's calls here), so the real
// paystack.service.ts runs in every test. Keyed by reference or email, so concurrent tests each steer only their
// own payments.

interface PaystackResult {
  status: string;
  amountPesewas: number;
  currency: string;
}

interface InitializeBody {
  email: string;
  amount: number;
  currency: string;
  reference: string;
}

const initialized = new Map<string, InitializeBody>(); // by reference
const forced = new Map<string, Partial<PaystackResult>>();
const failingEmails = new Set<string>();
const failingChecks = new Set<string>(); // by reference

// Transfers out, by our reference. What happens to one is decided by the account it goes to (planTransfer).
type TransferPlan =
  | "success"
  | "pending"
  | "failed"
  | "badAccount" // the recipient is refused
  | "refused" // the transfer is refused: nothing sent
  | "lostAnswer" // sent, but the answer never arrives
  | "neverArrived"; // the request never got through
interface TransferBody {
  amount: number;
  recipient: string;
  reference: string;
}
const plans = new Map<string, TransferPlan>(); // by account number
const recipientBanks = new Map<string, string>(); // by account number
const transfers = new Map<string, TransferBody & { status: string; calls: number }>();

function answer(status: number, message: string, data?: object) {
  return Response.json({ status: status === 200, message, data }, { status });
}

function answerTransfer(url: string, init?: RequestInit): Response {
  const looked = url.split("/transfer/verify/")[1];
  if (looked) {
    const transfer = transfers.get(decodeURIComponent(looked));
    return transfer ? answer(200, "Transfer retrieved", transfer) : answer(404, "Not found");
  }

  const body = JSON.parse(String(init?.body));
  if (url.endsWith("/transferrecipient")) {
    recipientBanks.set(body.account_number, body.bank_code);
    return plans.get(body.account_number) === "badAccount"
      ? answer(400, "Account number is invalid")
      : answer(200, "Recipient created", { recipient_code: `RCP_${body.account_number}` });
  }

  const { amount, recipient, reference } = body as TransferBody;
  const plan = plans.get(recipient.slice(4)) ?? "success";
  if (plan === "refused") return answer(400, "Your balance is not enough to fulfil this request");
  if (plan === "neverArrived") throw new TypeError("fetch failed");
  const calls = (transfers.get(reference)?.calls ?? 0) + 1;
  const status = plan === "lostAnswer" ? "success" : plan;
  transfers.set(reference, { amount, recipient, reference, status, calls });
  if (plan === "lostAnswer") throw new DOMException("Timed out", "TimeoutError");
  return answer(200, "Transfer queued", { status, reference });
}

export function answerPaystack(url: string, init?: RequestInit): Response {
  if (url.includes("/transfer")) return answerTransfer(url, init);

  if (url.endsWith("/transaction/initialize")) {
    const body = JSON.parse(String(init?.body)) as InitializeBody;
    if (failingEmails.has(body.email)) return answer(500, "Paystack is unavailable");

    initialized.set(body.reference, body);
    return answer(200, "Authorization URL created", {
      authorization_url: `https://checkout.paystack.test/${body.reference}`,
      access_code: `access-${body.reference}`,
      reference: body.reference,
    });
  }

  // By default a payment has gone through for exactly the amount it was started with.
  const reference = decodeURIComponent(url.split("/transaction/verify/")[1] ?? "");
  if (failingChecks.has(reference)) return answer(500, "Paystack is unavailable");
  const started = initialized.get(reference);
  if (!started) return answer(404, "Transaction reference not found");

  const result = {
    status: "success",
    amountPesewas: started.amount,
    currency: "GHS",
    ...forced.get(reference),
  };
  return answer(200, "Verification successful", {
    status: result.status,
    amount: result.amountPesewas,
    currency: result.currency,
    reference,
  });
}

// What the app sent Paystack to start this payment.
export function paystackRequestFor(reference: string) {
  return initialized.get(reference);
}

// What Paystack will report for this reference from now on (e.g. a different amount, or "abandoned").
export function forcePaystackResult(reference: string, result: Partial<PaystackResult>) {
  forced.set(reference, result);
}

// Makes starting a payment fail for this payer email.
export function failPaystackInitFor(email: string) {
  failingEmails.add(email);
}

// Makes looking up this payment fail, or work again.
export function failPaystackCheckFor(reference: string, fails: boolean) {
  if (fails) failingChecks.add(reference);
  else failingChecks.delete(reference);
}

// How transfers to this account number (as Paystack sees it: 0541234567) will go.
export function planTransfer(accountNumber: string, plan: TransferPlan) {
  plans.set(accountNumber, plan);
}

// The bank code Paystack was given for this account.
export function paystackBankOf(accountNumber: string) {
  return recipientBanks.get(accountNumber);
}

// What Paystack got for this transfer, how it stands, and how often it was asked for.
export function paystackTransfer(reference: string) {
  return transfers.get(reference);
}

export function setTransferStatus(reference: string, status: string) {
  transfers.get(reference)!.status = status;
}

// What Paystack would send in x-paystack-signature for this exact body.
export function signPaystack(body: string, secret = process.env.PAYSTACK_SECRET_KEY ?? "") {
  return createHmac("sha512", secret).update(body).digest("hex");
}
