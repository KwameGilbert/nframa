import { describe, expect, it } from "vitest";
import db from "../../src/database/knex.js";
import { checkPendingPayments, checkSentPayouts } from "../../src/controllers/wallet.controller.js";
import { payoutModel } from "../../src/models/payout.model.js";
import { walletModel } from "../../src/models/wallet.model.js";
import { fullPhone } from "./actors.js";
import { api, auth, expectStatus } from "./api.js";
import { trackForCleanup } from "./cleanup.js";
import type { TestGateway } from "./gateways.js";
import { bookableCommute, bookingRider, requestTrip } from "./trips.js";

type Rider = Awaited<ReturnType<typeof bookingRider>>;

export const MINUTE = 60_000;
let lastAccount = Date.now();

export async function topUp(rider: Rider, amount: number, body: object = {}) {
  const res = await api
    .post("/wallet/topup")
    .set(auth(rider.token))
    .send({ amount, ...body });
  expectStatus(res, 201);
  return res.body.data as { reference: string; authorizationUrl: string | null; method: string };
}

export async function saveAccount(rider: Rider, body: object, verified = false) {
  const res = await api.post("/payment-methods").set(auth(rider.token)).send(body);
  expectStatus(res, 201);
  const { id } = res.body.data as { id: string };
  trackForCleanup("paymentMethods", { id });
  if (verified) {
    await db("paymentMethods")
      .where({ id })
      .update({ verificationStatus: "verified", isVerified: true });
  }
  return id;
}

export const saveOwnNumber = (rider: Rider, network = "mtn") =>
  saveAccount(rider, { type: "mobile_money", network, phoneNumber: fullPhone(rider) });

export async function withdraw(rider: Rider, amount: number, paymentMethodId: string) {
  trackForCleanup("payouts", { userId: rider.userId });
  const res = await api
    .post("/riders/me/withdrawals")
    .set(auth(rider.token))
    .send({ amount, paymentMethodId });
  expectStatus(res, 201);
  return (await payoutModel.findById(res.body.data.id))!;
}

// The balance, after checking that the ledger adds up to it.
export async function balanceOf({ userId }: { userId: string }) {
  const { balance } = await walletModel.getWallet(userId);
  const { total } = await db("transactions")
    .where({ userId })
    .first(
      db.raw(`coalesce(sum(case
        when status = 'success' and direction = 'credit' then amount
        when status = 'success' or (status = 'pending' and type = 'payout') then -amount
        else 0 end), 0)::float8 as total`),
    );
  expect(balance).toBeCloseTo(total, 2);
  return balance;
}

export const payment = (reference: string) =>
  db("transactions").where({ providerReference: reference }).first();

const recent = { olderThanMs: -MINUTE, youngerThanMs: 60 * MINUTE };

// What must go the same whichever gateway is on. Each gateway has its own test file, as PAYMENT_PROVIDER is one setting
// for the whole file.
export function gatewayScenarios(gateway: TestGateway) {
  describe(`payments on ${gateway.label}`, () => {
    it("credits a top-up once, however many callbacks, checks and jobs come at the same time", async () => {
      const rider = await bookingRider(0);
      const { reference } = await topUp(rider, 12.35);
      expect((await payment(reference)).provider).toBe(gateway.name);

      const answers = await Promise.all([
        ...[1, 2, 3].map(() => gateway.callback(reference, "payment")),
        api.post(`/wallet/topup/${reference}/verify`).set(auth(rider.token)),
      ]);
      for (const res of answers) expectStatus(res, 200);
      await checkPendingPayments("test", recent, rider);
      expect(await balanceOf(rider)).toBe(12.35);
    });

    it("credits one whose callback never came, and leaves an unpaid one alone", async () => {
      const rider = await bookingRider(0);
      const [paid, unpaid] = [await topUp(rider, 10), await topUp(rider, 20)];
      gateway.setPayment(unpaid.reference, "unpaid");

      await checkPendingPayments("test", recent, rider);
      expect(await balanceOf(rider)).toBe(10);
      expect((await payment(paid.reference)).status).toBe("success");
      expect((await payment(unpaid.reference)).status).toBe("pending");

      gateway.setPayment(unpaid.reference, "paid");
      await gateway.callback(unpaid.reference, "payment");
      expect(await balanceOf(rider)).toBe(30);
    });

    it("refuses a different amount and a reversed payment", async () => {
      const rider = await bookingRider(0);
      const [less, back] = [await topUp(rider, 10), await topUp(rider, 20)];
      gateway.setPayment(less.reference, "paid", 100);
      gateway.setPayment(back.reference, "reversed");
      for (const { reference } of [less, back]) await gateway.callback(reference, "payment");

      expect(await balanceOf(rider)).toBe(0);
      const failed = await payment(less.reference);
      expect(failed).toMatchObject({ status: "failed" });
      expect(failed.metadata.failureReason).toMatch(new RegExp(`^${gateway.label} reported 100 `));
      expect((await payment(back.reference)).status).toBe("failed");
    });

    it("turns a paid trip into a request", async () => {
      const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
      const trip = await requestTrip(rider, commute, { paymentMethod: "mobile_money" });
      expectStatus(trip, 201);
      const started = await api
        .post("/trip-payments")
        .set(auth(rider.token))
        .send({ tripIds: [trip.body.data.id] });
      expectStatus(started, 201);

      expectStatus(await gateway.callback(started.body.data.reference, "payment"), 200);
      const checked = await api
        .post(`/trip-payments/${started.body.data.reference}/verify`)
        .set(auth(rider.token));
      expect(checked.body.data.status).toBe("success");
      expect(["pending", "accepted"]).toContain(checked.body.data.trips[0].status);
      expect(await balanceOf(rider)).toBe(trip.body.data.totalAmount);
    });

    it("isn't settled by the other gateway's callback", async () => {
      const rider = await bookingRider(50);
      const { reference } = await topUp(rider, 10);
      gateway.planTransfer(rider.phoneNumber, "phone", "pending");
      const payout = await withdraw(rider, 20, await saveOwnNumber(rider));

      const other = gateway.name === "paystack" ? "hubtel" : "paystack";
      const wrong = await api
        .post(`/webhooks/${other}`)
        .send({ ResponseCode: "0000", Data: { ClientReference: reference } });
      expect([200, 401]).toContain(wrong.status);
      expect((await payment(reference)).status).toBe("pending");

      gateway.setTransfer(payout.providerReference!, "success");
      expectStatus(await gateway.callback(reference, "payment"), 200);
      expectStatus(await gateway.callback(payout.providerReference!, "transfer"), 200);
      expect((await payoutModel.findById(payout.id))!.status).toBe("paid");
      expect(await balanceOf(rider)).toBe(40);
    });
  });

  describe(`withdrawals on ${gateway.label}`, () => {
    it("sends to mobile money and to a bank, minus the fee", async () => {
      const rider = await bookingRider(100);
      const own = await withdraw(rider, 20, await saveOwnNumber(rider));
      const bank = {
        type: "bank_account",
        bankCode: "040100",
        accountName: "Ama Mensah",
        accountNumber: String(++lastAccount),
      };
      const toBank = await withdraw(rider, 30, await saveAccount(rider, bank, true));

      expect([own.status, toBank.status]).toEqual(["paid", "paid"]);
      expect(gateway.transfer(own.providerReference!)).toEqual({ amountPesewas: 1900, calls: 1 });
      expect(gateway.transfer(toBank.providerReference!)).toEqual({
        amountPesewas: 2200,
        calls: 1,
      });
      expect(await balanceOf(rider)).toBe(50);
    });

    it("gives the money back when it's refused", async () => {
      const rider = await bookingRider(50);
      gateway.planTransfer(rider.phoneNumber, "phone", "refused");
      const payout = await withdraw(rider, 20, await saveOwnNumber(rider));
      expect(payout).toMatchObject({ status: "failed" });
      expect(payout.failureReason).toMatch(new RegExp(`^${gateway.label}`));
      expect(await balanceOf(rider)).toBe(50);
    });

    it("keeps it open when the answer is lost, and never sends it twice", async () => {
      const rider = await bookingRider(50);
      gateway.planTransfer(rider.phoneNumber, "phone", "lostAnswer");
      const payout = await withdraw(rider, 20, await saveOwnNumber(rider));
      expect(payout.status).toBe("approved");
      expect(await balanceOf(rider)).toBe(30);

      await db("payouts")
        .where({ id: payout.id })
        .update({ decidedAt: new Date(Date.now() - 6 * MINUTE) });
      await checkSentPayouts("test", rider);
      expect((await payoutModel.findById(payout.id))!.status).toBe("paid");
      expect(gateway.transfer(payout.providerReference!)!.calls).toBe(1);
      expect(await balanceOf(rider)).toBe(30);
    });

    it("gives the money back once when a paid one is returned", async () => {
      const rider = await bookingRider(50);
      const payout = await withdraw(rider, 20, await saveOwnNumber(rider));
      expect(payout.status).toBe("paid");
      gateway.setTransfer(payout.providerReference!, "failed");

      const event = () => gateway.callback(payout.providerReference!, "transfer");
      for (const res of await Promise.all([event(), event(), event()])) expectStatus(res, 200);
      expect((await payoutModel.findById(payout.id))!.status).toBe("failed");
      expect(await balanceOf(rider)).toBe(50);
    });
  });
}
