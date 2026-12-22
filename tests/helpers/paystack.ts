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

function answer(status: number, message: string, data?: object) {
  return Response.json({ status: status === 200, message, data }, { status });
}

export function answerPaystack(url: string, init?: RequestInit): Response {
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

// What Paystack would send in x-paystack-signature for this exact body.
export function signPaystack(body: string, secret = process.env.PAYSTACK_SECRET_KEY ?? "") {
  return createHmac("sha512", secret).update(body).digest("hex");
}
