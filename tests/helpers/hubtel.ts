// Hubtel's API as the app sees it, answered in-process (tests/setup.ts routes the app's calls here), so the real
// hubtel.service.ts runs in every test. Follows Hubtel's docs, capitals included. Keyed by reference or phone, so
// concurrent tests each steer only their own payments.

export type HubtelPlan =
  | "done" // finished at once
  | "accepted" // 0001: the result comes later
  | "refused"
  | "blocked" // 403: this server's address isn't approved
  | "serverError"
  | "unclear" // code 5000
  | "duplicate" // it already has this reference
  | "lostAnswer" // done, but the answer never arrives
  | "neverArrived"; // the request never got through

interface Money {
  url: string;
  authorization: string;
  body: Record<string, unknown>;
  calls: number;
}

const plans = new Map<string, HubtelPlan>(); // by phone or account number
const payments = new Map<
  string,
  Money & { status: string; amount: number | undefined; currency: null }
>();
const payouts = new Map<string, Money & { status: string }>();
const checks = new Map<string, number>(); // how often a reference was asked about
const down = new Set<string>(); // references whose check fails
const names = new Map<string, string | null | "fails">(); // who a phone or account number is registered to
const NO_BALANCES = {
  collected: 0 as number | undefined,
  forWithdrawals: 0 as number | undefined,
  move: "done" as HubtelPlan,
};
let account = { ...NO_BALANCES };
const moves: Omit<Money, "calls">[] = [];

const HOSTS =
  /^https:\/\/(?:developers\.hubtel\.com\/sandbox\/v1\/(\w[\w-]*)|(\w[\w-]*)\.hubtel\.com)(\/.*)$/;

export const isHubtel = (url: string) => HOSTS.test(url);

const json = (status: number, body: object) => Response.json(body, { status });
const lower = (body: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(body).map(([k, v]) => [k[0]!.toLowerCase() + k.slice(1), v]));

function act(
  plan: HubtelPlan,
  data: Record<string, unknown>,
  save: (status: "done" | "open") => void,
) {
  switch (plan) {
    case "refused":
      return json(200, { ResponseCode: "4075", Message: "Insufficient balance", Data: data });
    case "blocked":
      return new Response("Forbidden", { status: 403 });
    case "serverError":
      return json(503, { Message: "Unavailable" });
    case "unclear":
      save("done");
      return json(200, { ResponseCode: "5000", Message: "Something went wrong", Data: data });
    case "duplicate":
      save("done");
      return json(400, {
        ResponseCode: "4000",
        Message: "Provided client reference already exists. Please check and try again.",
      });
    case "neverArrived":
      throw new TypeError("fetch failed");
    case "lostAnswer":
      save("done");
      throw new DOMException("Timed out", "TimeoutError");
    case "accepted":
      save("open");
      return json(200, { ResponseCode: "0001", Message: "Pending", Data: data });
    case "done":
      save("done");
      return json(200, { ResponseCode: "0000", Message: "Success", Data: data });
  }
}

export function answerHubtel(url: string, init?: RequestInit): Response {
  const [, sandbox, live, path] = HOSTS.exec(url)!;
  const service = sandbox ?? live;
  const request = {
    url,
    authorization: new Headers(init?.headers).get("authorization") ?? "",
    body: init?.body ? JSON.parse(String(init.body)) : {},
  };
  const { body } = request;

  if (service === "payproxyapi") {
    if (body.totalAmount === FAILING_AMOUNT) return json(500, {});
    const reference = body.clientReference as string;
    // By default a page has been paid by the time anyone asks.
    payments.set(reference, {
      ...request,
      calls: 1,
      status: "Paid",
      amount: body.totalAmount,
      currency: null,
    });
    return json(200, {
      responseCode: "0000",
      status: "Success",
      data: {
        checkoutUrl: `https://pay.hubtel.test/${reference}`,
        checkoutId: reference,
        clientReference: reference,
        message: "",
      },
    });
  }

  if (service === "rmp") {
    const reference = body.ClientReference as string;
    return act(plans.get(body.CustomerMsisdn) ?? "accepted", { ClientReference: reference }, (s) =>
      payments.set(reference, {
        ...request,
        calls: (payments.get(reference)?.calls ?? 0) + 1,
        status: s === "done" ? "Paid" : "Unpaid",
        amount: body.Amount,
        currency: null,
      }),
    );
  }

  if (service === "smp") {
    const reference = body.ClientReference as string;
    const account = (body.RecipientMsisdn ?? body.BankAccountNumber) as string;
    return act(plans.get(account) ?? "done", { ClientReference: reference }, (s) =>
      payouts.set(reference, {
        ...request,
        calls: (payouts.get(reference)?.calls ?? 0) + 1,
        status: s === "done" ? "success" : "pending",
      }),
    );
  }

  if (service === "rnv") return answerName(new URL(url));

  if (service === "trnf") {
    if (request.body.ClientReference) {
      moves.push(request);
      return act(account.move, { amount: body.Amount, charges: 0 }, () => undefined);
    }
    const amount = {
      "/api/inter-transfers/collection-1": account.collected,
      "/api/inter-transfers/prepaid/disbursement-1": account.forWithdrawals,
    }[path!];
    if (amount === undefined) return json(500, {});
    return json(200, { responseCode: "0000", message: "Successful", data: { amount } });
  }

  const reference = new URL(url).searchParams.get("clientReference")!;
  checks.set(reference, (checks.get(reference) ?? 0) + 1);
  if (down.has(reference)) return json(500, {});

  if (service === "api-txnstatus" && path!.startsWith("/transactions/collection-1/status")) {
    const payment = payments.get(reference);
    if (!payment) return json(404, {});
    const { status, amount, currency } = payment;
    return json(200, {
      message: "Successful",
      responseCode: "0000",
      data: lower({ Status: status, Amount: amount, CurrencyCode: currency, Charges: 0.05 }),
    });
  }
  if (
    service === "smrsc" &&
    path!.startsWith("/api/merchants/disbursement-1/transactions/status")
  ) {
    const payout = payouts.get(reference);
    if (!payout) return json(404, {});
    return json(200, { ResponseCode: "success", Data: { transactionStatus: payout.status } });
  }
  return json(404, { message: `No such address: ${url}` });
}

// Unless a test says otherwise nobody is registered, so accounts wait for staff.
function answerName({ pathname, searchParams }: URL): Response {
  const base = "/v2/merchantaccount/merchants/collection-1";
  const bank = new RegExp(`${base}/bank/verify/300304/(\\w+)$`).exec(pathname)?.[1];
  const phone = pathname.endsWith(`${base}/mobilemoney/verify`)
    ? searchParams.get("customerMsisdn")
    : null;
  if (!bank && (!phone || searchParams.get("channel") !== "mtn-gh")) return json(404, {});

  const name = names.get((bank ?? phone)!) ?? null;
  if (name === "fails") return json(503, {});
  if (bank) {
    return name
      ? json(200, { responseCode: "0000", message: "Success", data: { name } })
      : json(424, { responseCode: "2001", message: "Could not verify", data: null });
  }
  return json(200, {
    message: "Success",
    responseCode: "0000",
    data: { isRegistered: !!name, name: name ?? "", status: "active", profile: "" },
  });
}

// A top-up of this much can't be started.
export const FAILING_AMOUNT = 13.13;

// How a prompt to, or a withdrawal to, this phone (233541234567) or bank account goes.
export function planHubtel(account: string, plan: HubtelPlan) {
  plans.set(account, plan);
}

// Who this phone (233541234567) or GCB account number is registered to. "fails": Hubtel can't be asked.
export function registerName(accountNumber: string, name: string | "fails") {
  names.set(accountNumber, name);
}

// The balances of our own two accounts, undefined when one can't be read, and how moving money between them goes.
export function setHubtelAccount(change: Partial<typeof account>) {
  account = { ...NO_BALANCES, ...change };
}

export const hubtelMoves = () => moves;

export const hubtelPayment = (reference: string) => payments.get(reference);
export const hubtelPayout = (reference: string) => payouts.get(reference);
export const hubtelChecks = (reference: string) => checks.get(reference) ?? 0;

// What Hubtel will say about this payment from now on.
export function setHubtelPayment(
  reference: string,
  change: { status?: "Paid" | "Unpaid" | "Refunded"; amount?: number | undefined },
) {
  Object.assign(payments.get(reference)!, change);
}

export function setHubtelPayout(reference: string, status: string) {
  payouts.get(reference)!.status = status;
}

export function failHubtelCheckFor(reference: string, fails: boolean) {
  if (fails) down.add(reference);
  else down.delete(reference);
}

// What Hubtel posts to /webhooks/hubtel.
export const hubtelCallback = (reference: string, code = "0000") => ({
  ResponseCode: code,
  Message: code === "0000" ? "success" : "failed",
  Data: { ClientReference: reference, Amount: 1, TransactionId: "h-1" },
});
