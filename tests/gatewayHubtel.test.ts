import { beforeAll, describe, expect, it } from "vitest";
import db from "../src/database/knex.js";
import { alertAboutStuckMoney } from "../src/controllers/wallet.controller.js";
import { payoutModel, type Payout } from "../src/models/payout.model.js";
import { checkPayout } from "../src/services/payout.service.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { createSignedInAdmin, loginAsSuperAdmin } from "./helpers/actors.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import * as data from "./helpers/data.js";
import { setVerification } from "./helpers/paymentMethods.js";
import {
  balanceOf,
  gatewayScenarios,
  MINUTE,
  payment,
  saveAccount,
  saveOwnNumber,
  topUp,
  withdraw,
} from "./helpers/gatewayScenarios.js";
import { hubtelGateway } from "./helpers/gateways.js";
import {
  FAILING_AMOUNT,
  failHubtelCheckFor,
  hubtelCallback,
  hubtelChecks,
  hubtelPayment,
  hubtelPayout,
  planHubtel,
  setHubtelPayment,
  setHubtelPayout,
} from "./helpers/hubtel.js";
import { bookableCommute, bookingRider, requestTrip } from "./helpers/trips.js";

process.env.PAYMENT_PROVIDER = "hubtel";
gatewayScenarios(hubtelGateway);

type Rider = Awaited<ReturnType<typeof bookingRider>>;

const AUTHORIZATION = `Basic ${Buffer.from("test-id:test-key").toString("base64")}`;
const CALLBACK_URL = "https://api.nframa.test/webhooks/hubtel";

const callback = (body: object) => api.post("/webhooks/hubtel").send(body);
const verify = (rider: Rider, reference: string) =>
  api.post(`/wallet/topup/${reference}/verify`).set(auth(rider.token));
const askToPay = (rider: Rider, body: object) =>
  api
    .post("/wallet/topup")
    .set(auth(rider.token))
    .send({ amount: 10, method: "prompt", ...body });

let staff: Awaited<ReturnType<typeof createSignedInAdmin>>;
let viewer: Awaited<ReturnType<typeof createSignedInAdmin>>;

beforeAll(async () => {
  const { token } = await loginAsSuperAdmin();
  [staff, viewer] = await Promise.all([
    createSignedInAdmin(token, { payouts: { read: true, update: true } }),
    createSignedInAdmin(token, { payouts: { read: true } }),
  ]);
});

describe("what Hubtel is sent", () => {
  it("a page, in cedis, with our own addresses", async () => {
    const rider = await bookingRider(0);
    const started = await topUp(rider, 25.5);
    expect(started).toMatchObject({
      method: "page",
      authorizationUrl: `https://pay.hubtel.test/${started.reference}`,
      accessCode: null,
    });
    expect(hubtelPayment(started.reference)).toMatchObject({
      url: "https://payproxyapi.hubtel.com/items/initiate",
      authorization: AUTHORIZATION,
      body: {
        totalAmount: 25.5,
        callbackUrl: CALLBACK_URL,
        returnUrl: "https://api.nframa.test/payments/return",
        cancellationUrl: "https://api.nframa.test/payments/return",
        merchantAccountNumber: "collection-1",
        clientReference: started.reference,
      },
    });
  });

  it("a withdrawal, with the network's or the bank's own code", async () => {
    const rider = await bookingRider(100);
    const own = await withdraw(rider, 20, await saveOwnNumber(rider, "airteltigo"));
    expect(hubtelPayout(own.providerReference!)).toMatchObject({
      url: "https://smp.hubtel.com/api/merchants/disbursement-1/send/mobilemoney",
      authorization: AUTHORIZATION,
      body: {
        Amount: 19,
        Channel: "tigo-gh",
        RecipientMsisdn: `233${rider.phoneNumber}`,
        PrimaryCallbackURL: CALLBACK_URL,
        ClientReference: own.providerReference,
      },
    });

    const accountNumber = String(Date.now());
    const bank = await saveAccount(rider, {
      type: "bank_account",
      bankCode: "040100",
      accountName: "Ama Mensah",
      accountNumber,
    });
    const toBank = await withdraw(rider, 30, bank);
    expect(hubtelPayout(toBank.providerReference!)).toMatchObject({
      url: "https://smp.hubtel.com/api/merchants/disbursement-1/send/bank/gh/300304",
      body: {
        Amount: 22,
        BankAccountNumber: accountNumber,
        BankAccountName: "Ama Mensah",
        PrimaryCallbackUrl: CALLBACK_URL,
      },
    });
  });

  it("the same at the sandbox's address", async () => {
    const rider = await bookingRider(0);
    process.env.HUBTEL_SANDBOX = "true";
    const { reference } = await topUp(rider, 10).finally(() => delete process.env.HUBTEL_SANDBOX);
    expect(hubtelPayment(reference)!.url).toBe(
      "https://developers.hubtel.com/sandbox/v1/payproxyapi/items/initiate",
    );
  });
});

describe("a page Hubtel can't open", () => {
  it("answers 502 and fails the top-up", async () => {
    const rider = await bookingRider(0);
    const res = await api
      .post("/wallet/topup")
      .set(auth(rider.token))
      .send({ amount: FAILING_AMOUNT });
    expectStatus(res, 502);
    const rows = await db("transactions").where({ userId: rider.userId });
    expect(rows).toMatchObject([{ status: "failed" }]);
  });
});

describe("GET /payments/return", () => {
  it("is a small public page", async () => {
    const res = await api.get("/payments/return?anything=1");
    expectStatus(res, 200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.text).toContain("You can go back to Nframa");
  });
});

describe("paying by a prompt", () => {
  it("is offered first, with what it needs", async () => {
    const rider = await bookingRider(0);
    const res = await api.get("/payment-options").set(auth(rider.token));
    expect(res.body.data.items).toMatchObject([
      { method: "prompt", fields: ["paymentMethodId"] },
      { method: "page", fields: [] },
    ]);
  });

  it("goes to the rider's own number, and is credited once they approve", async () => {
    const rider = await bookingRider(0);
    const paymentMethodId = await saveOwnNumber(rider);
    const { reference, ...started } = await topUp(rider, 10, { method: "prompt", paymentMethodId });
    expect(started).toMatchObject({ method: "prompt", authorizationUrl: null });
    expect(hubtelPayment(reference)).toMatchObject({
      url: "https://rmp.hubtel.com/merchantaccount/merchants/collection-1/receive/mobilemoney",
      body: {
        CustomerMsisdn: `233${rider.phoneNumber}`,
        Channel: "mtn-gh",
        Amount: 10,
        PrimaryCallbackUrl: CALLBACK_URL,
        ClientReference: reference,
      },
    });

    const waiting = await verify(rider, reference);
    expect(waiting.body.data.status).toBe("pending");
    setHubtelPayment(reference, { status: "Paid" });
    expectStatus(await callback(hubtelCallback(reference)), 200);
    expect(await balanceOf(rider)).toBe(10);
  });

  it("works for a trip, and says so when the rider refuses", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const paymentMethodId = await saveOwnNumber(rider, "vodafone");
    const trip = await requestTrip(rider, commute, { paymentMethod: "mobile_money" });
    const pay = () =>
      api
        .post("/trip-payments")
        .set(auth(rider.token))
        .send({ tripIds: [trip.body.data.id], method: "prompt", paymentMethodId });
    const status = async (reference: string) =>
      (await api.post(`/trip-payments/${reference}/verify`).set(auth(rider.token))).body.data
        .status;

    const first = await pay();
    expectStatus(first, 201);
    const { reference } = first.body.data;
    expect(await status(reference)).toBe("pending");
    expectStatus(await callback(hubtelCallback(reference, "2001")), 200);
    expect(await status(reference)).toBe("declined");
    expect((await payment(reference)).status).toBe("pending");

    // An old refusal never beats Hubtel saying it's paid.
    const again = (await pay()).body.data.reference as string;
    setHubtelPayment(again, { status: "Paid" });
    expectStatus(await callback(hubtelCallback(again, "2001")), 200);
    expect(await status(again)).toBe("success");
  });

  it("goes only to a Ghana number the payer saved, and not one staff rejected", async () => {
    const [rider, stranger] = await Promise.all([bookingRider(0), bookingRider(0)]);
    const phoneNumber = `+233${data.ghanaPhoneNumber()}`;
    const other = { type: "mobile_money", network: "mtn", phoneNumber };
    const saved = await saveAccount(rider, other);
    await setVerification(saved, "failed");
    const foreign = await saveAccount(rider, {
      ...other,
      phoneNumber: `+2348${String(Date.now()).slice(-9)}`,
    });

    expectStatus(await askToPay(rider, {}), 400);
    expectStatus(await askToPay(rider, { paymentMethodId: await saveOwnNumber(stranger) }), 404);
    for (const paymentMethodId of [saved, foreign]) {
      expectStatus(await askToPay(rider, { paymentMethodId }), 409);
    }
    expect(await db("transactions").where({ userId: rider.userId })).toEqual([]);

    await setVerification(saved, "verified");
    expectStatus(await askToPay(rider, { paymentMethodId: saved }), 201);
  });

  it.each(["lostAnswer", "serverError", "unclear", "duplicate"] as const)(
    "stays open when it may have reached the phone (%s)",
    async (plan) => {
      const rider = await bookingRider(0);
      planHubtel(`233${rider.phoneNumber}`, plan);
      const paymentMethodId = await saveOwnNumber(rider);
      const { reference } = await topUp(rider, 10, { method: "prompt", paymentMethodId });
      expect((await payment(reference)).status).toBe("pending");
      const res = await verify(rider, reference);
      expectStatus(res, 200);
      // The imitation never got the serverError one, so it's as good as unpaid.
      expect(res.body.data.status).toBe(plan === "serverError" ? "pending" : "success");
    },
  );

  it.each(["refused", "blocked"] as const)("fails when Hubtel won't send it (%s)", async (plan) => {
    const rider = await bookingRider(0);
    planHubtel(`233${rider.phoneNumber}`, plan);
    expectStatus(await askToPay(rider, { paymentMethodId: await saveOwnNumber(rider) }), 502);
    const rows = await db("transactions").where({ userId: rider.userId });
    expect(rows).toMatchObject([{ status: "failed" }]);
  });
});

describe("POST /webhooks/hubtel", () => {
  it("credits nothing on its own word", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 10);
    setHubtelPayment(reference, { status: "Unpaid" });
    expectStatus(await callback(hubtelCallback(reference)), 200);
    expect(await balanceOf(rider)).toBe(0);
    expect((await payment(reference)).status).toBe("pending");
  });

  it("ignores a reference we don't have without asking Hubtel, and refuses nonsense", async () => {
    const unknown = "nf000000000000000000000000";
    const res = await callback(hubtelCallback(unknown));
    expectStatus(res, 200);
    expect(res.body.message).toBe("Webhook ignored");
    expect(hubtelChecks(unknown)).toBe(0);
    for (const body of [{}, { ResponseCode: "0000" }, { ResponseCode: "0000", Data: {} }]) {
      expectStatus(await callback(body), 400);
    }
  });

  it("a late failure doesn't undo a payment", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 10);
    await callback(hubtelCallback(reference));
    await callback(hubtelCallback(reference, "2001"));
    expect(await balanceOf(rider)).toBe(10);
  });

  it("a payment with no amount stays open until Hubtel says how much", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 10);
    setHubtelPayment(reference, { amount: undefined });
    expectStatus(await callback(hubtelCallback(reference)), 502);
    expect((await payment(reference)).status).toBe("pending");
    setHubtelPayment(reference, { amount: 10 });
    await callback(hubtelCallback(reference));
    expect(await balanceOf(rider)).toBe(10);
  });

  it("answers 502 while Hubtel can't be asked, and changes nothing", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 10);
    failHubtelCheckFor(reference, true);
    expectStatus(await callback(hubtelCallback(reference)), 502);
    expect((await payment(reference)).status).toBe("pending");
    failHubtelCheckFor(reference, false);
    expectStatus(await callback(hubtelCallback(reference)), 200);
    expect(await balanceOf(rider)).toBe(10);
  });
});

describe("a withdrawal Hubtel can't answer for", () => {
  const decide = (id: string, action: string, body?: object, admin = staff) =>
    api.post(`/admin/payouts/${id}/${action}`).set(auth(admin.token)).send(body);
  const reason = "Not in Hubtel's list";
  const age = async ({ id }: Payout, hours: number) => {
    await db("payouts")
      .where({ id })
      .update({ decidedAt: new Date(Date.now() - hours * 60 * MINUTE) });
    return (await payoutModel.findById(id))!;
  };

  async function lost(plan: Parameters<typeof planHubtel>[1]) {
    const rider = await bookingRider(50);
    planHubtel(`233${rider.phoneNumber}`, plan);
    const payout = await withdraw(rider, 20, await saveOwnNumber(rider));
    expect(payout.status).toBe("approved");
    return { rider, payout };
  }

  it.each(["serverError", "unclear", "duplicate", "neverArrived", "accepted"] as const)(
    "is never given back on a guess (%s)",
    async (plan) => {
      const { rider, payout } = await lost(plan);
      expect(await balanceOf(rider)).toBe(30);
      const sent = plan === "unclear" || plan === "duplicate";
      const outcome = await checkPayout(await age(payout, 25));
      expect(outcome.payout.status).toBe(sent ? "paid" : "approved");
      expect(await balanceOf(rider)).toBe(30);
    },
  );

  it("staff are told about it after a day, once", async () => {
    const { rider, payout } = await lost("neverArrived");
    await age(payout, 25);
    expect(await alertAboutStuckMoney("test", rider)).toMatchObject({ withdrawals: 1 });
    expect(await alertAboutStuckMoney("test", rider)).toMatchObject({ withdrawals: 0 });
  });

  it("staff can check again", async () => {
    const { rider, payout } = await lost("accepted");
    const waiting = await decide(payout.id, "check");
    expectStatus(waiting, 200);
    expect(waiting.body.data.status).toBe("approved");

    setHubtelPayout(payout.providerReference!, "success");
    const paid = await decide(payout.id, "check");
    expect(paid.body.data).toMatchObject({ status: "paid", provider: "hubtel" });
    expect(await balanceOf(rider)).toBe(30);
    await flushActivityLogs();
    const logs = await db("activityLogs").where({ action: "payout.check", targetId: payout.id });
    expect(logs).toMatchObject([{ actorId: staff.userId }]);
  });

  it("staff can mark it as not sent, after a day and with a reason", async () => {
    const { rider, payout } = await lost("neverArrived");
    expectStatus(await decide(payout.id, "mark-not-sent", { reason }), 409);
    await age(payout, 25);
    expectStatus(await decide(payout.id, "mark-not-sent", {}), 400);
    expectStatus(await decide(payout.id, "mark-not-sent", { reason }, viewer), 403);
    expect(await balanceOf(rider)).toBe(30);

    const answers = await Promise.all([
      decide(payout.id, "mark-not-sent", { reason }),
      decide(payout.id, "mark-not-sent", { reason }),
    ]);
    expect(answers.some((res) => res.status === 200)).toBe(true);
    expect(await balanceOf(rider)).toBe(50);
    expect(await payoutModel.findById(payout.id)).toMatchObject({
      status: "failed",
      failureReason: `Marked as not sent by staff: ${reason}`,
    });
    expectStatus(await decide(payout.id, "check"), 409);
  });

  it("a status we don't know is left to them", async () => {
    const { rider, payout } = await lost("accepted");
    setHubtelPayout(payout.providerReference!, "reversed");
    expect((await checkPayout(await age(payout, 25))).payout.status).toBe("approved");
    expectStatus(await decide(payout.id, "mark-not-sent", { reason }), 200);
    expect(await balanceOf(rider)).toBe(50);
  });

  it("isn't opened when Hubtel doesn't accept this server", async () => {
    const rider = await bookingRider(50);
    planHubtel(`233${rider.phoneNumber}`, "blocked");
    expect((await withdraw(rider, 20, await saveOwnNumber(rider))).status).toBe("failed");
    expect(await balanceOf(rider)).toBe(50);
  });

  it("not when it turns out paid, is still being worked on, or can't be asked about", async () => {
    const [paid, working, silent] = await Promise.all([
      lost("lostAnswer"),
      lost("accepted"),
      lost("neverArrived"),
    ]);
    for (const { payout } of [paid, working, silent]) await age(payout, 25);
    failHubtelCheckFor(silent.payout.providerReference!, true);

    const turnedOut = await decide(paid.payout.id, "mark-not-sent", { reason });
    expectStatus(turnedOut, 200);
    expect(turnedOut.body.data.status).toBe("paid");
    const refused = await decide(working.payout.id, "mark-not-sent", { reason });
    expectStatus(refused, 409);
    expect(refused.body.error).toBe("Hubtel is still working on this payout");
    expectStatus(await decide(silent.payout.id, "mark-not-sent", { reason }), 502);
    for (const { rider } of [paid, working, silent]) expect(await balanceOf(rider)).toBe(30);
  });

  it("a conclusion that it was never sent can't undo one paid meanwhile", async () => {
    const { rider, payout } = await lost("accepted");
    await payoutModel.settle(payout.id, { status: "paid" });
    const failed = { status: "failed" as const, note: "n", failureReason: "r" };
    const late = await payoutModel.settle(payout.id, failed, { evenIfPaid: false });
    expect(late).toMatchObject({ changed: false, payout: { status: "paid" } });
    expect(await balanceOf(rider)).toBe(30);
  });

  it("needs a payout that exists and was sent", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    expectStatus(await decide(missing, "check"), 404);
    expectStatus(await decide(missing, "mark-not-sent", { reason }), 404);
    const rider = await bookingRider(500);
    const waiting = await withdraw(rider, 300, await saveOwnNumber(rider));
    expectStatus(await decide(waiting.id, "check"), 409);
    expectStatus(await decide(waiting.id, "mark-not-sent", { reason }), 409);
  });
});
