import { afterEach, describe, expect, it } from "vitest";
import { BANKS, findBank } from "../src/config/banks.js";
import db from "../src/database/knex.js";
import { walletModel } from "../src/models/wallet.model.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import { trackForCleanup } from "./helpers/cleanup.js";
import { paystackBankOf } from "./helpers/paystack.js";
import { bookableCommute, bookingRider, requestTrip } from "./helpers/trips.js";

// Which ways to pay and which banks there are, whichever gateway is on.

type Rider = Awaited<ReturnType<typeof bookingRider>>;

afterEach(() => {
  process.env.PAYMENT_PROVIDER = "paystack";
});

let lastAccount = Date.now();
const accountNumber = () => String(++lastAccount);

function saveBank(rider: Rider, body: object) {
  return api
    .post("/payment-methods")
    .set(auth(rider.token))
    .send({ type: "bank_account", accountName: "Ama Mensah", ...body });
}

// A verified bank account, whatever staff would have said.
async function savedBank(rider: Rider, body: object) {
  const res = await saveBank(rider, body);
  expectStatus(res, 201);
  const { id } = res.body.data as { id: string };
  trackForCleanup("paymentMethods", { id });
  await db("paymentMethods")
    .where({ id })
    .update({ verificationStatus: "verified", isVerified: true });
  return { id, details: res.body.data.details };
}

function withdraw(rider: Rider, paymentMethodId: string) {
  trackForCleanup("payouts", { userId: rider.userId });
  return api
    .post("/riders/me/withdrawals")
    .set(auth(rider.token))
    .send({ amount: 20, paymentMethodId });
}

describe("GET /payment-options", () => {
  it("lists what the gateway offers, and nothing while none is set up", async () => {
    const rider = await bookingRider(0);
    const options = () => api.get("/payment-options").set(auth(rider.token));

    const res = await options();
    expectStatus(res, 200);
    expect(res.body.data.items).toEqual([
      {
        method: "page",
        title: "Mobile money or card",
        description: "Pay on Paystack's secure page",
        fields: [],
      },
    ]);

    process.env.PAYMENT_PROVIDER = "unknown";
    expect((await options()).body.data.items).toEqual([]);
    expectStatus(await api.get("/payment-options"), 401);
  });
});

describe("choosing how to pay", () => {
  it("takes a top-up with or without the method", async () => {
    const rider = await bookingRider(0);
    for (const body of [{ amount: 10 }, { amount: 10, method: "page" }]) {
      const res = await api.post("/wallet/topup").set(auth(rider.token)).send(body);
      expectStatus(res, 201);
      expect(res.body.data).toMatchObject({ method: "page", amount: 10 });
      expect(res.body.data.authorizationUrl).toMatch(/^https:/);
    }
  });

  it("refuses one the gateway doesn't offer, and records nothing", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await requestTrip(rider, commute, { paymentMethod: "mobile_money" });
    expectStatus(trip, 201);
    const post = (path: string, body: object) =>
      api
        .post(path)
        .set(auth(rider.token))
        .send({ method: "prompt", ...body });

    for (const res of [
      await post("/wallet/topup", { amount: 10 }),
      await post("/trip-payments", { tripIds: [trip.body.data.id] }),
    ]) {
      expectStatus(res, 409);
      expect(res.body.error).toBe("This way of paying isn't available right now");
    }
    expectStatus(await post("/wallet/topup", { amount: 10, method: "cash" }), 400);
    expect(await db("transactions").where({ userId: rider.userId })).toEqual([]);
  });
});

describe("the bank list", () => {
  it("has each code once, for us and for each gateway", () => {
    const unique = (codes: (string | undefined)[]) => {
      const known = codes.filter(Boolean);
      expect(new Set(known).size).toBe(known.length);
    };
    unique(BANKS.map(({ code }) => code));
    unique(BANKS.map(({ codes }) => codes.paystack));
    unique(BANKS.map(({ codes }) => codes.hubtel));
    unique(BANKS.map(({ name }) => name));
  });

  it("GET /banks lists only the ones the gateway in use can pay", async () => {
    const rider = await bookingRider(0);
    const names = async () => {
      const res = await api.get("/banks").set(auth(rider.token));
      expectStatus(res, 200);
      return res.body.data.items as { code: string; name: string }[];
    };

    const onPaystack = await names();
    expect(onPaystack).toContainEqual({ code: "140100", name: "CalBank" });
    expect(onPaystack.map(({ name }) => name)).not.toContain("GHL Bank");

    process.env.PAYMENT_PROVIDER = "hubtel";
    const onHubtel = await names();
    // The same code as on Paystack, so a saved account still works after a switch.
    expect(onHubtel).toContainEqual({ code: "140100", name: "CalBank" });
    expect(onHubtel.map(({ name }) => name)).toContain("GHL Bank");
    expect(onHubtel.map(({ name }) => name)).not.toContain("Société Générale Ghana");
    expectStatus(await api.get("/banks"), 401);
  });

  it("refuses to save an account at a bank it doesn't know", async () => {
    const rider = await bookingRider(0);
    const res = await saveBank(rider, { bankCode: "999999", accountNumber: accountNumber() });
    expectStatus(res, 400);
    expect(res.body.error).toBe("Unknown bank: choose one from GET /banks");
  });
});

describe("the rider app's wrong CalBank code", () => {
  it("is corrected when an account is saved, and only for CalBank", async () => {
    const rider = await bookingRider(0);
    const calBank = await savedBank(rider, {
      bankCode: "060100",
      bankName: "CalBank",
      accountNumber: accountNumber(),
    });
    expect(calBank.details).toMatchObject({ bankCode: "140100", bankName: "CalBank" });

    const uba = await savedBank(rider, { bankCode: "060100", accountNumber: accountNumber() });
    expect(uba.details).toMatchObject({
      bankCode: "060100",
      bankName: "United Bank for Africa (UBA)",
    });
    expect(findBank({ bankCode: "060100", bankName: "UBA Ghana" })?.code).toBe("060100");
  });

  it("is corrected when money goes to an account saved before", async () => {
    const rider = await bookingRider(50);
    const number = accountNumber();
    const { id } = await savedBank(rider, { bankCode: "140100", accountNumber: number });
    // As the app used to save it.
    await db("paymentMethods")
      .where({ id })
      .update({
        metadata: JSON.stringify({
          bankCode: "060100",
          bankName: "CalBank",
          accountNumber: number,
          accountName: "Ama Mensah",
        }),
      });

    const res = await withdraw(rider, id);
    expectStatus(res, 201);
    expect(res.body.data.status).toBe("paid");
    expect(paystackBankOf(number)).toBe("140100");
  });
});

describe("a bank the gateway in use can't pay", () => {
  it("is refused before any money moves", async () => {
    const rider = await bookingRider(50);
    const { id } = await savedBank(rider, { bankCode: "300362", accountNumber: accountNumber() });

    const res = await withdraw(rider, id);
    expectStatus(res, 409);
    expect(res.body.error).toBe("Money can't be sent to this bank right now");
    expect((await walletModel.getWallet(rider.userId)).balance).toBe(50);
    expect(await db("payouts").where({ userId: rider.userId })).toEqual([]);

    // Saved when any code was accepted.
    await db("paymentMethods")
      .where({ id })
      .update({ metadata: JSON.stringify({ bankCode: "GCB", accountNumber: accountNumber() }) });
    const unknown = await withdraw(rider, id);
    expectStatus(unknown, 409);
    expect(unknown.body.error).toMatch(/Remove it and save it again/);
  });
});
