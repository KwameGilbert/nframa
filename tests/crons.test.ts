import cron from "node-cron";
import { afterAll, describe, expect, it, vi } from "vitest";
import { constants } from "../src/config/constants/index.js";
import {
  alertAboutStuckMoney,
  checkPendingPayments,
  checkSentPayouts,
} from "../src/controllers/wallet.controller.js";
import { defineCron, runCronWithLock } from "../src/crons/defineCron.js";
import { CRON_JOBS, findCronJob } from "../src/crons/index.js";
import db from "../src/database/knex.js";
import { transactionModel } from "../src/models/transaction.model.js";
import { tripModel } from "../src/models/trip.model.js";
import { walletModel } from "../src/models/wallet.model.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { notifyMoneyDesk, notifyWallet } from "../src/services/notificationEvents.service.js";
import { runEach } from "../src/utils/runEach.js";
import { fullPhone } from "./helpers/actors.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import { trackForCleanup } from "./helpers/cleanup.js";
import {
  failPaystackCheckFor,
  forcePaystackResult,
  paystackTransfer,
  planTransfer,
  setTransferStatus,
  signPaystack,
} from "./helpers/paystack.js";
import {
  bookableCommute,
  bookingRider,
  expectHoldsMatchTrips,
  requestTrip,
} from "./helpers/trips.js";

// The money jobs are always narrowed to a test's own rider: run whole, they would settle other files' payments.

const MINUTE = constants.time.MINUTE_MS;
const HOUR = constants.time.HOUR_MS;
const RECENT = { olderThanMs: 5 * MINUTE, youngerThanMs: HOUR };
const JOB = "checkRecentPayments";

const checked: string[] = [];

afterAll(async () => {
  await flushActivityLogs();
  await db("activityLogs").where({ method: "CRON" }).whereIn("targetId", checked).del();
  await db("stuckMoneyChecks").whereIn("targetId", checked).del();
});

// Moves a payment's start into the past, which the append-only ledger otherwise refuses.
async function startedAgo(reference: string, ms: number) {
  const { id } = (await transactionModel.findByReference(reference))!;
  checked.push(id);
  await db.transaction(async (trx) => {
    await trx.raw(`SET LOCAL ledger.allowDelete = 'on'`);
    await trx("transactions")
      .where({ id })
      .update({ createdAt: new Date(Date.now() - ms) });
  });
  return id;
}

async function topUp(rider: { token: string }, amount: number, age: number) {
  const res = await api.post("/wallet/topup").set(auth(rider.token)).send({ amount });
  expectStatus(res, 201);
  const { reference } = res.body.data as { reference: string };
  return { reference, id: await startedAgo(reference, age) };
}

async function unpaidTrip() {
  const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
  const booked = await requestTrip(rider, commute, { paymentMethod: "mobile_money" });
  expectStatus(booked, 201);
  const trip = booked.body.data as { id: string; totalAmount: number };
  checked.push(trip.id);
  const paid = await api
    .post("/trip-payments")
    .set(auth(rider.token))
    .send({ tripIds: [trip.id] });
  expectStatus(paid, 201);
  const { reference } = paid.body.data as { reference: string };
  await startedAgo(reference, 6 * MINUTE);
  return { driver, rider, trip, reference };
}

async function withdrawal(plan: Parameters<typeof planTransfer>[1], age: number) {
  const rider = await bookingRider(50);
  trackForCleanup("payouts", { userId: rider.userId });
  const phoneNumber = fullPhone(rider);
  const saved = await api
    .post("/payment-methods")
    .set(auth(rider.token))
    .send({ type: "mobile_money", network: "mtn", phoneNumber });
  expectStatus(saved, 201);
  trackForCleanup("paymentMethods", { id: saved.body.data.id });
  planTransfer(`0${rider.phoneNumber}`, plan);
  const res = await api
    .post("/riders/me/withdrawals")
    .set(auth(rider.token))
    .send({ amount: 20, paymentMethodId: saved.body.data.id });
  expectStatus(res, 201);
  const { id } = res.body.data as { id: string };
  checked.push(id);
  const [payout] = await db("payouts")
    .where({ id })
    .update({ decidedAt: new Date(Date.now() - age) })
    .returning(["id", "providerReference"]);
  return { rider, id, reference: payout.providerReference as string };
}

// The balance, after checking that it's what the ledger adds up to.
async function balanceOf({ userId }: { userId: string }) {
  const { balance } = await walletModel.getWallet(userId);
  const ledger = await db("transactions")
    .where({ userId })
    .where((q) => q.where({ status: "success" }).orWhere({ status: "pending", type: "payout" }))
    .first(
      db.raw(
        `coalesce(sum(case when direction = 'credit' then amount else -amount end), 0)::float8 as total`,
      ),
    );
  expect(balance).toBeCloseTo(ledger.total, 2);
  return balance;
}

const payoutStatus = async (id: string) => (await db("payouts").where({ id }).first()).status;

const deskAlerts = () => vi.mocked(notifyMoneyDesk).mock.calls.length;

describe("the list of jobs", () => {
  it("gives every job its own name and a valid schedule", () => {
    expect(new Set(CRON_JOBS.map(({ name }) => name)).size).toBe(CRON_JOBS.length);
    for (const { name, schedule } of CRON_JOBS) {
      expect(cron.validate(schedule), `${name}: ${schedule}`).toBe(true);
    }
    // Each schedule belongs to one job, and none is forgotten.
    expect(CRON_JOBS).toHaveLength(Object.keys(constants.schedules.CRON_SCHEDULES).length);
  });

  it("finds a job by name", () => {
    expect(findCronJob("releaseDueEarnings")?.name).toBe("releaseDueEarnings");
    expect(findCronJob("noSuchJob")).toBeUndefined();
  });
});

describe("running a job with its lock", () => {
  const job = (name: string, run: () => Promise<void>) =>
    defineCron({ name: `test-${name}`, schedule: "* * * * *", run });

  it("skips a run while another one is going, then runs again", async () => {
    let runs = 0;
    let finish = () => {};
    let started = () => {};
    const underway = new Promise<void>((resolve) => (started = resolve));
    const slow = job("locked", async () => {
      runs++;
      started();
      await new Promise<void>((resolve) => (finish = resolve));
    });

    const first = runCronWithLock(slow);
    await underway;
    expect(await runCronWithLock(slow)).toBe("skipped");
    // Another job isn't held up by it.
    expect(await runCronWithLock(job("other", async () => {}))).toBe("finished");
    finish();
    expect(await first).toBe("finished");
    expect(runs).toBe(1);

    const again = runCronWithLock(slow);
    await vi.waitFor(() => expect(runs).toBe(2));
    finish();
    expect(await again).toBe("finished");
  });

  it("reports a failing job instead of throwing, and frees its lock", async () => {
    let broken = true;
    const flaky = job("fails", async () => {
      if (broken) throw new Error("The gateway is down");
    });

    expect(await runCronWithLock(flaky)).toBe("failed");
    broken = false;
    expect(await runCronWithLock(flaky)).toBe("finished");
  });

  it("survives losing its lock connection", async () => {
    const dropped = job("dropped", async () => {
      await db.raw(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'
          AND objid = hashtext(?)::oid
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        ["cron:test-dropped"],
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(await runCronWithLock(dropped)).toBe("finished");
    expect(await runCronWithLock(dropped)).toBe("finished");
  });
});

describe("runEach", () => {
  it("handles every item, a few at a time, whatever fails", async () => {
    let running = 0;
    let most = 0;
    const items = Array.from({ length: 12 }, (_, i) => ({ id: String(i) }));

    const counts = await runEach(items, 5, async ({ id }) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      if (id === "3") throw new Error("This one fails");
      return id === "4" ? "" : "done";
    });

    expect(counts).toEqual({ done: 10, failed: 1 });
    expect(most).toBe(5);
  });
});

describe("payments whose webhook never came", () => {
  it("credits a top-up once, tells the rider and records which job did it", async () => {
    const rider = await bookingRider(0);
    const { id } = await topUp(rider, 25, 6 * MINUTE);

    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({ settled: 1 });
    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({});

    expect(await balanceOf(rider)).toBe(25);
    expect(notifyWallet).toHaveBeenCalledWith(rider.userId, "topUp", {
      id,
      amount: 25,
      currency: "GHS",
    });
    await flushActivityLogs();
    expect(await db("activityLogs").where({ targetId: id, method: "CRON" })).toMatchObject([
      { action: "wallet.topup_settled", actorId: rider.userId, path: JOB, requestBody: null },
    ]);
  });

  it("confirms the trip a payment was for, and the driver hears of it", async () => {
    const { rider, trip } = await unpaidTrip();

    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({ settled: 1 });

    expect(await tripModel.findById(trip.id)).toMatchObject({
      status: "pending",
      heldAmount: trip.totalAmount,
    });
    expect(await balanceOf(rider)).toBe(trip.totalAmount);
    await expectHoldsMatchTrips(rider.userId);
  });

  it("finishes a payment that was credited but whose trip was never confirmed", async () => {
    const { rider, trip, reference } = await unpaidTrip();
    await walletModel.settleTopUp(reference);
    expect((await tripModel.findById(trip.id))!.status).toBe("awaiting_payment");

    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({ settled: 1 });

    expect((await tripModel.findById(trip.id))!.status).toBe("pending");
    expect(await balanceOf(rider)).toBe(trip.totalAmount);
  });

  it("credits once when the webhook and the job come together", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 30, 6 * MINUTE);
    const body = JSON.stringify({ event: "charge.success", data: { reference } });

    const [webhook] = await Promise.all([
      api
        .post("/webhooks/paystack")
        .set("Content-Type", "application/json")
        .set("x-paystack-signature", signPaystack(body))
        .send(body),
      checkPendingPayments(JOB, RECENT, rider),
    ]);

    expectStatus(webhook, 200);
    expect(await balanceOf(rider)).toBe(30);
  });

  it("leaves unpaid ones, and ones outside its ages, alone", async () => {
    const rider = await bookingRider(0);
    const [unpaid, tooNew, tooOld] = await Promise.all([
      topUp(rider, 10, 6 * MINUTE),
      topUp(rider, 11, MINUTE),
      topUp(rider, 12, 2 * HOUR),
    ]);
    forcePaystackResult(unpaid.reference, { status: "abandoned" });

    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({});

    for (const { reference } of [unpaid, tooNew, tooOld]) {
      expect((await transactionModel.findByReference(reference))!.status).toBe("pending");
    }
    expect(await balanceOf(rider)).toBe(0);
  });

  it("refuses a wrong amount", async () => {
    const rider = await bookingRider(0);
    const { reference } = await topUp(rider, 40, 6 * MINUTE);
    forcePaystackResult(reference, { amountPesewas: 400 });

    expect(await checkPendingPayments(JOB, RECENT, rider)).toEqual({ refused: 1 });
    expect(await balanceOf(rider)).toBe(0);
  });
});

describe("withdrawals whose webhook never came", () => {
  it("marks one paid, once, and records which job did it", async () => {
    const { rider, id, reference } = await withdrawal("lostAnswer", 6 * MINUTE);

    expect(await checkSentPayouts("checkSentWithdrawals", rider)).toEqual({ paid: 1 });
    expect(await checkSentPayouts("checkSentWithdrawals", rider)).toEqual({});

    expect(await payoutStatus(id)).toBe("paid");
    expect(await balanceOf(rider)).toBe(30);
    expect(paystackTransfer(reference)!.calls).toBe(1);
    await flushActivityLogs();
    expect(await db("activityLogs").where({ targetId: id, method: "CRON" })).toMatchObject([
      { action: "payout.paid", actorId: rider.userId, path: "checkSentWithdrawals" },
    ]);
  });

  it("gives the money back when it failed, and leaves a waiting or new one alone", async () => {
    const [failed, waiting, recent] = await Promise.all([
      withdrawal("pending", 6 * MINUTE),
      withdrawal("pending", 6 * MINUTE),
      withdrawal("lostAnswer", MINUTE),
    ]);
    setTransferStatus(failed.reference, "failed");

    expect(await checkSentPayouts("checkSentWithdrawals", failed.rider)).toEqual({ failed: 1 });
    expect(await checkSentPayouts("checkSentWithdrawals", waiting.rider)).toEqual({});
    expect(await checkSentPayouts("checkSentWithdrawals", recent.rider)).toEqual({});

    expect(await balanceOf(failed.rider)).toBe(50);
    expect(await balanceOf(waiting.rider)).toBe(30);
    expect(await payoutStatus(recent.id)).toBe("approved");
  });
});

describe("money still unclear after days", () => {
  it("tries again after a failed check, credits it then, and tells staff only after a day of failing", async () => {
    const rider = await bookingRider(0);
    const [back, gone] = await Promise.all([
      topUp(rider, 15, 49 * HOUR),
      topUp(rider, 16, 49 * HOUR),
    ]);
    const before = deskAlerts();
    const run = () => alertAboutStuckMoney("alertAboutStuckMoney", rider);
    const none = { payments: 0, withdrawals: 0 };

    failPaystackCheckFor(back.reference, true);
    failPaystackCheckFor(gone.reference, true);
    expect(await run()).toEqual(none);
    expect(deskAlerts()).toBe(before);

    failPaystackCheckFor(back.reference, false);
    expect(await run()).toEqual(none);
    expect(await balanceOf(rider)).toBe(15);

    await db("stuckMoneyChecks")
      .where({ targetId: gone.id })
      .update({ createdAt: new Date(Date.now() - 25 * HOUR) });
    expect(await run()).toEqual({ payments: 1, withdrawals: 0 });
    expect(await run()).toEqual(none);
    expect(deskAlerts()).toBe(before + 1);
  });

  it("tells staff once about a payment and a withdrawal, but not about an unfinished checkout", async () => {
    const { rider } = await withdrawal("pending", 25 * HOUR);
    const [unclear, unfinished, late] = await Promise.all([
      topUp(rider, 10, 49 * HOUR),
      topUp(rider, 11, 49 * HOUR),
      topUp(rider, 12, 49 * HOUR),
    ]);
    forcePaystackResult(unclear.reference, { status: "processing" });
    forcePaystackResult(unfinished.reference, { status: "abandoned" });
    const before = deskAlerts();

    expect(await alertAboutStuckMoney("alertAboutStuckMoney", rider)).toEqual({
      payments: 1,
      withdrawals: 1,
    });
    expect(notifyMoneyDesk).toHaveBeenCalledWith("payments", 1);
    expect(notifyMoneyDesk).toHaveBeenCalledWith("withdrawals", 1);
    expect(await alertAboutStuckMoney("alertAboutStuckMoney", rider)).toEqual({
      payments: 0,
      withdrawals: 0,
    });
    expect(deskAlerts()).toBe(before + 2);

    // The last check still credits one that turns out to be paid: 50 - 20 + 12.
    expect((await transactionModel.findByReference(late.reference))!.status).toBe("success");
    expect(await balanceOf(rider)).toBe(42);
  });
});
