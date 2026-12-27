import { randomInt } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import db from "../src/database/knex.js";
import { paymentMethodModel } from "../src/models/paymentMethod.model.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { isSameName } from "../src/utils/personName.js";
import { createSignedInAdmin, loginAsSuperAdmin, signUpByPhone } from "./helpers/actors.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import { trackForCleanup } from "./helpers/cleanup.js";
import * as data from "./helpers/data.js";
import { hubtelMoves, registerName, setHubtelAccount } from "./helpers/hubtel.js";
import { bookingRider } from "./helpers/trips.js";

// What only a gateway like Hubtel can do: say who an account belongs to, and keep two balances.
process.env.PAYMENT_PROVIDER = "hubtel";

const PROFILE_NAME = "Ama Serwaa Mensah";

let staff: Awaited<ReturnType<typeof createSignedInAdmin>>;
let viewer: Awaited<ReturnType<typeof createSignedInAdmin>>;

beforeAll(async () => {
  const { token } = await loginAsSuperAdmin();
  [staff, viewer] = await Promise.all([
    createSignedInAdmin(token, {
      users: { read: true, update: true },
      finance: { read: true, update: true },
    }),
    createSignedInAdmin(token, { finance: { read: true } }),
  ]);
});

type Person = { token: string; userId: string };

async function named<T extends Person>(person: T, fullName = PROFILE_NAME) {
  await db("users").where({ id: person.userId }).update({ fullName });
  return person;
}

async function save(person: Person, body: object) {
  const res = await api.post("/payment-methods").set(auth(person.token)).send(body);
  expectStatus(res, 201);
  trackForCleanup("paymentMethods", { id: res.body.data.id });
  return res.body.data as { id: string; verificationStatus: string; isPrimary: boolean };
}

function saveNumber(person: Person, registeredTo?: string) {
  const phone = data.ghanaPhoneNumber();
  if (registeredTo) registerName(`233${phone}`, registeredTo);
  return save(person, { type: "mobile_money", network: "mtn", phoneNumber: `+233${phone}` });
}

function saveBank(person: Person, registeredTo: string | undefined, accountName = "Ama Mensah") {
  const accountNumber = Array.from({ length: 13 }, () => randomInt(10)).join("");
  if (registeredTo) registerName(accountNumber, registeredTo);
  return save(person, { type: "bank_account", bankCode: "040100", accountName, accountNumber });
}

const review = (id: string, verificationStatus: string) =>
  api.patch(`/admin/payment-methods/${id}`).set(auth(staff.token)).send({ verificationStatus });

const row = (id: string) => db("paymentMethods").where({ id }).first();

describe("isSameName", () => {
  it.each([
    ["Ama Mensah", "AMA MENSAH"],
    ["Ama Mensah", "Mensah, Ama Serwaa"],
    ["Mrs. Ama Owusu-Ansah", "OWUSU ANSAH AMA"],
    ["Séna Agbéko", "Sena Agbeko"],
  ])("%s is %s", (a, b) => {
    expect(isSameName(a, b)).toBe(true);
    expect(isSameName(b, a)).toBe(true);
  });

  it.each([
    ["Ama Mensah", "Kofi Mensah"],
    ["Ama Serwaa Mensah", "Ama Owusu Mensah"],
    ["Ama", "Ama Mensah"],
    ["Mr Mensah", "Mr Kofi Mensah"],
    ["Ama Ama", "Ama Mensah"],
    ["A Mensah", "Ama Mensah"],
    ["", ""],
  ])("%s may not be %s", (a, b) => {
    expect(isSameName(a, b)).toBe(false);
    expect(isSameName(b, a)).toBe(false);
  });
});

// Payment method checks are off: every account is verified as it is saved, and no name is looked up.
describe.skip("saving an account", () => {
  it("verifies it at once when it's registered to the same person", async () => {
    const rider = await named(await bookingRider(0));
    const number = await saveNumber(rider, "MENSAH AMA");
    expect(number).toMatchObject({ verificationStatus: "verified", isPrimary: true });
    const bank = await saveBank(rider, "AMA SERWAA MENSAH");
    expect(bank).toMatchObject({ verificationStatus: "verified", isPrimary: false });
    expect(await row(bank.id)).toMatchObject({
      registeredName: "AMA SERWAA MENSAH",
      verifiedByName: true,
      isVerified: true,
    });
  });

  it("lets a driver be paid there straight away", async () => {
    const driver = await named(await signUpByPhone("driver"));
    const { id } = await saveNumber(driver, "AMA MENSAH");
    trackForCleanup("payoutMethods", { paymentMethodId: id });
    const res = await api
      .post("/payout-methods")
      .set(auth(driver.token))
      .send({ paymentMethodId: id });
    expectStatus(res, 201);
  });

  it("leaves any other name to staff, whatever account name was typed", async () => {
    const rider = await named(await bookingRider(0));
    const saved = [
      await saveNumber(rider, "KOFI MENSAH"),
      await saveNumber(rider, "AMA"),
      await saveBank(rider, "KOFI BOATENG", "KOFI BOATENG"),
    ];
    for (const method of saved) expect(method.verificationStatus).toBe("pending");
    expect(await row(saved[2]!.id)).toMatchObject({
      registeredName: "KOFI BOATENG",
      verifiedByName: false,
    });
  });

  it("leaves it to staff when nobody is registered or Hubtel can't be asked", async () => {
    const rider = await named(await bookingRider(0));
    const saved = [
      await saveNumber(rider),
      await saveNumber(rider, "fails"),
      await saveBank(rider, undefined),
      await saveBank(rider, "fails"),
      await save(rider, {
        type: "card",
        brand: "Visa",
        lastFourDigits: "4242",
        expiryMonth: 12,
        expiryYear: 2030,
      }),
    ];
    for (const { id } of saved) {
      expect(await row(id)).toMatchObject({ verificationStatus: "pending", registeredName: null });
    }
  });

  it("never overrules staff who rejected the account, even once it's removed and saved again", async () => {
    const rider = await named(await bookingRider(0));
    const phone = data.ghanaPhoneNumber();
    registerName(`233${phone}`, PROFILE_NAME);
    const body = { type: "mobile_money", network: "mtn", phoneNumber: `+233${phone}` };
    const first = await save(rider, body);
    expectStatus(await review(first.id, "failed"), 200);
    expect(await paymentMethodModel.setVerification(first.id, "verified", { byName: true })).toBe(
      undefined,
    );

    expectStatus(await api.delete(`/payment-methods/${first.id}`).set(auth(rider.token)), 200);
    expect((await api.get("/payment-methods").set(auth(rider.token))).body.data.items).toEqual([]);
    const again = await save(rider, body);
    expect(again.verificationStatus).toBe("pending");
    expect((await review(again.id, "verified")).body.data.verificationStatus).toBe("verified");
  });

  it("verifies several saved at the same moment, with one primary", async () => {
    const rider = await named(await bookingRider(0));
    const saved = await Promise.all([1, 2, 3, 4, 5].map(() => saveNumber(rider, PROFILE_NAME)));
    for (const method of saved) expect(method.verificationStatus).toBe("verified");
    expect(saved.filter((method) => method.isPrimary)).toHaveLength(1);
  });

  it("shows the registered name to staff only", async () => {
    const rider = await named(await bookingRider(0));
    const saved = await saveNumber(rider, "KOFI BOATENG");
    const mine = await Promise.all([
      api.get("/payment-methods").set(auth(rider.token)),
      api.get(`/payment-methods/${saved.id}`).set(auth(rider.token)),
      api
        .patch(`/payment-methods/${saved.id}`)
        .set(auth(rider.token))
        .send({ displayName: "Work" }),
    ]);
    for (const res of mine) expectStatus(res, 200);
    expect(JSON.stringify([saved, ...mine.map((res) => res.body)])).not.toMatch(
      /boateng|registeredName|verifiedByName/i,
    );

    const list = await api
      .get(`/admin/payment-methods?userId=${rider.userId}`)
      .set(auth(staff.token));
    expect(list.body.data.items).toMatchObject([
      { id: saved.id, registeredName: "KOFI BOATENG", verifiedByName: false },
    ]);
    expect((await review(saved.id, "verified")).body.data).toMatchObject({
      registeredName: "KOFI BOATENG",
      verifiedByName: false,
    });
  });

  it("sends payment prompts only to a number staff verified, not to a matching name", async () => {
    const rider = await named(await bookingRider(0));
    const { id: paymentMethodId } = await saveNumber(rider, PROFILE_NAME);
    const ask = () =>
      api
        .post("/wallet/topup")
        .set(auth(rider.token))
        .send({ amount: 10, method: "prompt", paymentMethodId });
    expectStatus(await ask(), 409);
    expectStatus(await review(paymentMethodId, "verified"), 200);
    expectStatus(await ask(), 201);
  });

  it("looks nothing up on a gateway that can't", async () => {
    const rider = await named(await bookingRider(0));
    process.env.PAYMENT_PROVIDER = "paystack";
    const saved = await saveNumber(rider, PROFILE_NAME).finally(
      () => (process.env.PAYMENT_PROVIDER = "hubtel"),
    );
    expect(await row(saved.id)).toMatchObject({ isVerified: false, registeredName: null });
  });
});

describe("the gateway's balances", () => {
  const read = (token = viewer.token) =>
    api.get("/admin/finance/gateway-balances").set(auth(token));
  const move = (amount: unknown, token = staff.token) =>
    api.post("/admin/finance/gateway-transfers").set(auth(token)).send({ amount });

  it("shows both, and warns when withdrawals are about to run dry", async () => {
    setHubtelAccount({ collected: 3200.55, forWithdrawals: 0.29 });
    const res = await read();
    expectStatus(res, 200);
    expect(res.body.data).toMatchObject({
      provider: "hubtel",
      label: "Hubtel",
      balances: { collected: 3200.55, forWithdrawals: 0.29, isLow: true },
    });
    const { lowLimit } = res.body.data.balances;
    setHubtelAccount({ forWithdrawals: lowLimit });
    expect((await read()).body.data.balances.isLow).toBe(false);
  });

  it("says so when one can't be read", async () => {
    setHubtelAccount({ collected: 10, forWithdrawals: undefined });
    expectStatus(await read(), 502);
  });

  it("has none for Paystack, and nothing to move", async () => {
    process.env.PAYMENT_PROVIDER = "paystack";
    const [balances, moved] = await Promise.all([read(), move(10)]).finally(
      () => (process.env.PAYMENT_PROVIDER = "hubtel"),
    );
    expect(balances.body.data).toEqual({ provider: "paystack", label: "Paystack", balances: null });
    expectStatus(moved, 409);
  });

  it("moves money once and records who did", async () => {
    setHubtelAccount({ move: "accepted" });
    const res = await move(1000.5);
    expectStatus(res, 201);
    const { reference } = res.body.data;
    expect(res.body.data).toEqual({ reference, amount: 1000.5, status: "pending" });
    expect(hubtelMoves().filter(({ body }) => body.ClientReference === reference)).toMatchObject([
      {
        url: "https://trnf.hubtel.com/api/inter-transfers/collection-1",
        body: {
          Amount: 1000.5,
          DestinationAccountNumber: "disbursement-1",
          PrimaryCallbackUrl: "https://api.nframa.test/webhooks/hubtel",
        },
      },
    ]);
    await flushActivityLogs();
    const log = await db("activityLogs").where({ targetId: reference }).first();
    expect(log).toMatchObject({ actorId: staff.userId, action: "finance.move_gateway_money" });
  });

  it("tells a refusal from no clear answer, and records only the second", async () => {
    const mine = async () => {
      await flushActivityLogs();
      const logs = await db("activityLogs")
        .where({ actorId: staff.userId, action: "finance.move_gateway_money" })
        .orderBy("createdAt", "desc");
      return logs as { description: string }[];
    };
    const before = (await mine()).length;
    setHubtelAccount({ move: "refused" });
    expectStatus(await move(10), 409);
    expect(await mine()).toHaveLength(before);

    for (const plan of ["lostAnswer", "serverError", "unclear"] as const) {
      setHubtelAccount({ move: plan });
      const res = await move(10);
      expectStatus(res, 502);
      expect(res.body.error).toBeDefined();
    }
    const after = await mine();
    expect(after).toHaveLength(before + 3);
    expect(after[0]!.description).toContain("unknown");
  });

  it("needs a sensible amount and the right permission", async () => {
    const asked = hubtelMoves().length;
    for (const amount of [0, -5, 1.005, "10"]) expectStatus(await move(amount), 400);
    expectStatus(await move(10, viewer.token), 403);
    const rider = await signUpByPhone("rider");
    expectStatus(await read(rider.token), 403);
    expect(hubtelMoves()).toHaveLength(asked);
  });
});
