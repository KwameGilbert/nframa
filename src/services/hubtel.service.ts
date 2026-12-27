import { findBank } from "../config/banks.js";
import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { hubtelCallbackSchema } from "../schemas/wallet.schema.js";
import { AppError } from "../utils/AppError.js";
import type {
  AccountToLookUp,
  GatewayBalances,
  PaymentCheck,
  PaymentProvider,
  PaymentWebhook,
  StartedPayment,
  StartPaymentInput,
  StartTransferInput,
  TransferCheck,
} from "./payment.service.js";

const { HUBTEL } = constants.providers;
const logger = createLogger("app");

// What Hubtel answered. Its APIs disagree on capitals (ResponseCode, responseCode): only this file has to know.
interface Answer<T> {
  httpStatus: number;
  code: string | undefined;
  message: string;
  data: T | undefined;
}

// This is the only file that knows Hubtel's API or its keys.
function settings() {
  const {
    HUBTEL_API_ID: apiId,
    HUBTEL_API_KEY: apiKey,
    HUBTEL_COLLECTION_ACCOUNT: collectionAccount,
    HUBTEL_DISBURSEMENT_ACCOUNT: disbursementAccount,
    PUBLIC_API_URL: publicApiUrl,
  } = process.env;
  if (!apiId || !apiKey || !collectionAccount || !disbursementAccount || !publicApiUrl) {
    throw AppError.serviceUnavailable("Payments are not configured");
  }
  const ownUrl = publicApiUrl.replace(/\/+$/, "");
  return {
    authorization: `Basic ${Buffer.from(`${apiId}:${apiKey}`).toString("base64")}`,
    // Payments arrive in one account and withdrawals leave from the other.
    collectionAccount,
    disbursementAccount,
    callbackUrl: `${ownUrl}/webhooks/hubtel`,
    returnUrl: `${ownUrl}/payments/return`,
  };
}

const isSandbox = () => process.env.HUBTEL_SANDBOX === "true";

// Sandbox money isn't real, but the wallet it lands in is.
function warnAboutSandbox(what: string): void {
  if (isSandbox() && process.env.NODE_ENV === "production") {
    logger.error(`HUBTEL_SANDBOX is on in production: this ${what} moves no real money`);
  }
}

// Throws when no answer came (a timeout, no connection): whatever was asked may still have happened.
async function call<T>(service: string, path: string, body?: object): Promise<Answer<T>> {
  const base = isSandbox() ? `${HUBTEL.SANDBOX_URL}/${service}` : `https://${service}.hubtel.com`;
  const res = await fetch(`${base}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: settings().authorization, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(HUBTEL.TIMEOUT_MS),
  });
  const answer = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const data = (answer?.Data ?? answer?.data ?? undefined) as
    (T & { Description?: string }) | undefined;
  return {
    httpStatus: res.status,
    code: (answer?.ResponseCode ?? answer?.responseCode) as string | undefined,
    message: String(answer?.Message ?? answer?.message ?? data?.Description ?? "no message"),
    data,
  };
}

const describe = ({ httpStatus, code, message }: Answer<unknown>) =>
  `Hubtel answered ${httpStatus} ${code ?? "without a code"}: ${message}`;

// Whether Hubtel said no for certain. "This reference already exists" isn't a no: it has the first one.
function isRefused({ httpStatus, code, message }: Answer<unknown>): boolean {
  // Our keys or this server's address aren't accepted, with or without a code: nothing got in.
  if (httpStatus === 401 || httpStatus === 403) return true;
  return (
    httpStatus < 500 &&
    HUBTEL.REFUSED_CODES.includes(code ?? "") &&
    !/already exists|duplicate/i.test(message)
  );
}

// Hubtel has nothing under this reference. Its docs don't show this answer, only that 404 means it.
const isUnknownReference = ({ httpStatus, code }: Answer<unknown>) =>
  httpStatus === 404 || (httpStatus < 500 && code === HUBTEL.VALIDATION_CODE);

const inCedis = (pesewas: number) => pesewas / 100;
const inPesewas = (cedis: number) => Math.round(cedis * 100);

// International, without the plus.
const msisdn = (phoneNumber: unknown) => String(phoneNumber).replace(/^\+/, "");

const byReference = (reference: string) => `clientReference=${encodeURIComponent(reference)}`;

async function startPayment(input: StartPaymentInput): Promise<StartedPayment> {
  warnAboutSandbox("payment");
  return input.method === "prompt" ? sendPrompt(input) : openCheckout(input);
}

// Hubtel's own page. Nobody has its address until this returns, so any failure means it can't be paid.
async function openCheckout(input: StartPaymentInput): Promise<StartedPayment> {
  const { collectionAccount, callbackUrl, returnUrl } = settings();
  const answer = await call<{ checkoutUrl?: string }>(HUBTEL.SERVICES.CHECKOUT, "/items/initiate", {
    totalAmount: inCedis(input.amountPesewas),
    description: HUBTEL.PAYMENT_DESCRIPTION,
    callbackUrl,
    returnUrl,
    cancellationUrl: returnUrl,
    merchantAccountNumber: collectionAccount,
    clientReference: input.reference,
  });
  if (answer.code !== HUBTEL.DONE_CODE || !answer.data?.checkoutUrl) {
    throw new Error(describe(answer));
  }
  return { checkoutUrl: answer.data.checkoutUrl, accessCode: null };
}

// A request on the payer's phone. Fails only when Hubtel refused it: after anything unclear the request may still
// have reached the phone and be paid, so the payment stays open.
async function sendPrompt({
  reference,
  amountPesewas,
  phone,
}: StartPaymentInput): Promise<StartedPayment> {
  if (!phone) throw new Error("A prompt needs the phone to send it to");
  const { collectionAccount, callbackUrl } = settings();
  const started = { checkoutUrl: null, accessCode: null };

  let answer;
  try {
    answer = await call(
      HUBTEL.SERVICES.PROMPT,
      `/merchantaccount/merchants/${collectionAccount}/receive/mobilemoney`,
      {
        CustomerMsisdn: msisdn(phone.number),
        Channel: HUBTEL.NETWORK_CHANNELS[phone.network],
        Amount: inCedis(amountPesewas),
        PrimaryCallbackUrl: callbackUrl,
        Description: HUBTEL.PAYMENT_DESCRIPTION,
        ClientReference: reference,
      },
    );
  } catch (err) {
    logger.warn({ err, reference }, "Prompt sent with no answer: checking later");
    return started;
  }
  if (isRefused(answer)) throw new Error(describe(answer));
  if (answer.code !== HUBTEL.PENDING_CODE && answer.code !== HUBTEL.DONE_CODE) {
    logger.warn(
      { reference, answer: describe(answer) },
      "Prompt sent, unclear answer: checking later",
    );
  }
  return started;
}

// Payments a callback said were refused. Hubtel's check only knows "Unpaid", which also means waiting, so this is
// what tells the payer to try again. Only that: callbacks aren't signed. In memory, as losing it costs a message.
const refusedPayments = new Set<string>();

function rememberRefusal(reference: string, refused: boolean): void {
  refusedPayments.delete(reference);
  if (!refused) return;
  refusedPayments.add(reference);
  if (refusedPayments.size > HUBTEL.REFUSALS_REMEMBERED) {
    refusedPayments.delete(refusedPayments.values().next().value as string);
  }
}

async function checkPayment(reference: string): Promise<PaymentCheck> {
  const answer = await call<{ status?: string; amount?: number; currencyCode?: string | null }>(
    HUBTEL.SERVICES.PAYMENT_STATUS,
    `/transactions/${settings().collectionAccount}/status?${byReference(reference)}`,
  );
  const { status, amount, currencyCode } = answer.data ?? {};
  const result = {
    amountPesewas: inPesewas(amount ?? 0),
    currency: currencyCode || constants.payments.CURRENCY,
  };
  if (answer.code === HUBTEL.DONE_CODE) {
    // Without a readable amount it would count as the wrong one, which fails a payment for good.
    if (status === "Paid" && typeof amount !== "number") {
      throw new Error(`Hubtel says ${reference} is paid without saying how much`);
    }
    if (status === "Paid") return { ...result, status: "success" };
    if (status === "Refunded") return { ...result, status: "reversed" };
    // Unpaid is waiting, refused and expired alike, so it never fails a payment.
    if (status === "Unpaid") {
      return { ...result, status: refusedPayments.has(reference) ? "declined" : "abandoned" };
    }
  }
  // Most likely a page nobody paid on.
  if (isUnknownReference(answer)) return { ...result, status: "abandoned" };
  throw new Error(describe(answer));
}

async function startTransfer(input: StartTransferInput): Promise<TransferCheck> {
  warnAboutSandbox("withdrawal");
  const { disbursementAccount, callbackUrl } = settings();
  const { type, name, details } = input.recipient;
  const common = {
    Amount: inCedis(input.amountPesewas),
    Description: input.reason,
    ClientReference: input.reference,
  };
  const path = `/api/merchants/${disbursementAccount}/send`;

  let answer;
  if (type === "mobile_money") {
    answer = await call(HUBTEL.SERVICES.PAYOUT, `${path}/mobilemoney`, {
      ...common,
      RecipientName: name,
      RecipientMsisdn: msisdn(details.phoneNumber),
      Channel: HUBTEL.NETWORK_CHANNELS[String(details.network)],
      // Really spelled like this here, and PrimaryCallbackUrl everywhere else.
      PrimaryCallbackURL: callbackUrl,
    });
  } else {
    const bank = findBank(details);
    if (!bank?.codes.hubtel) return { status: "failed", reason: "Hubtel can't pay this bank" };
    answer = await call(HUBTEL.SERVICES.PAYOUT, `${path}/bank/gh/${bank.codes.hubtel}`, {
      ...common,
      BankName: bank.name,
      BankAccountNumber: details.accountNumber,
      BankAccountName: name,
      PrimaryCallbackUrl: callbackUrl,
    });
  }

  return readSending(answer);
}

// What became of money we asked it to send. Throws when it doesn't say.
function readSending(answer: Answer<unknown>): TransferCheck {
  if (answer.code === HUBTEL.DONE_CODE) return { status: "success" };
  if (answer.code === HUBTEL.PENDING_CODE) return { status: "pending" };
  if (isRefused(answer)) return { status: "failed", reason: describe(answer) };
  throw new Error(describe(answer));
}

async function checkTransfer(reference: string): Promise<TransferCheck> {
  const answer = await call<{ transactionStatus?: string }>(
    HUBTEL.SERVICES.PAYOUT_STATUS,
    `/api/merchants/${settings().disbursementAccount}/transactions/status?${byReference(reference)}`,
  );
  const status = answer.data?.transactionStatus?.toLowerCase();
  if (answer.httpStatus < 400 && status) {
    if (status === "success") return { status: "success" };
    if (status === "failed") {
      return { status: "failed", reason: "Hubtel reported the withdrawal as failed" };
    }
    if (status === "pending" || status === "processing") return { status: "pending" };
    // Hubtel documents only "success". A word we don't know waits for staff rather than returning money on a guess.
    logger.warn({ reference, status }, "Hubtel withdrawal has an unknown status");
    return { status: "unknown" };
  }
  // Not proof that it was never sent, so it's not notFound: staff decide.
  if (isUnknownReference(answer)) return { status: "unknown" };
  throw new Error(describe(answer));
}

async function lookUpName({ type, details }: AccountToLookUp): Promise<string | null> {
  const merchant = `/v2/merchantaccount/merchants/${settings().collectionAccount}`;
  let path;
  if (type === "mobile_money") {
    const query = new URLSearchParams({
      channel: HUBTEL.NETWORK_CHANNELS[String(details.network)] ?? "",
      customerMsisdn: msisdn(details.phoneNumber),
    });
    path = `${merchant}/mobilemoney/verify?${query}`;
  } else {
    const bankCode = findBank(details)?.codes.hubtel;
    if (!bankCode) return null;
    path = `${merchant}/bank/verify/${bankCode}/${encodeURIComponent(String(details.accountNumber))}`;
  }
  const answer = await call<{ name?: string | null; isRegistered?: boolean }>(
    HUBTEL.SERVICES.NAMES,
    path,
  );
  if (answer.code === HUBTEL.DONE_CODE) {
    return (answer.data?.isRegistered !== false && answer.data?.name?.trim()) || null;
  }
  if (answer.httpStatus < 500 && HUBTEL.UNKNOWN_NAME_CODES.includes(answer.code ?? "")) return null;
  throw new Error(describe(answer));
}

async function balanceAt(path: string): Promise<number> {
  const answer = await call<{ amount?: number }>(
    HUBTEL.SERVICES.BALANCES,
    `/api/inter-transfers/${path}`,
  );
  if (answer.code !== HUBTEL.DONE_CODE || typeof answer.data?.amount !== "number") {
    throw new Error(describe(answer));
  }
  return inPesewas(answer.data.amount);
}

async function getBalances(): Promise<GatewayBalances> {
  const { collectionAccount, disbursementAccount } = settings();
  const [collectedPesewas, forWithdrawalsPesewas] = await Promise.all([
    balanceAt(collectionAccount),
    balanceAt(`prepaid/${disbursementAccount}`),
  ]);
  return { collectedPesewas, forWithdrawalsPesewas };
}

async function moveToWithdrawals({
  reference,
  amountPesewas,
}: {
  reference: string;
  amountPesewas: number;
}): Promise<TransferCheck> {
  warnAboutSandbox("transfer");
  const { collectionAccount, disbursementAccount, callbackUrl } = settings();
  return readSending(
    await call(HUBTEL.SERVICES.BALANCES, `/api/inter-transfers/${collectionAccount}`, {
      Amount: inCedis(amountPesewas),
      Description: "Nframa money for withdrawals",
      ClientReference: reference,
      DestinationAccountNumber: disbursementAccount,
      PrimaryCallbackUrl: callbackUrl,
    }),
  );
}

// Hubtel doesn't sign its callbacks, so one is only a hint to go and ask Hubtel itself.
function readWebhook({ body }: PaymentWebhook): string | undefined {
  const callback = hubtelCallbackSchema.safeParse(body);
  if (!callback.success) {
    throw AppError.badRequest("Not a Hubtel callback");
  }
  const { ResponseCode: code, Data: data } = callback.data;
  rememberRefusal(data.ClientReference, code === HUBTEL.FAILED_CODE);
  return data.ClientReference;
}

export const hubtelProvider: PaymentProvider = {
  label: "Hubtel",
  options: [
    {
      method: "prompt",
      title: "Approve on your phone",
      description: "We send a request to your mobile money number: approve it with your PIN",
      fields: ["paymentMethodId"],
    },
    {
      method: "page",
      title: "Mobile money or card",
      description: "Pay on Hubtel's secure page",
      fields: [],
    },
  ],
  assertConfigured: () => void settings(),
  startPayment,
  checkPayment,
  startTransfer,
  checkTransfer,
  lookUpName,
  getBalances,
  moveToWithdrawals,
  readWebhook,
};
