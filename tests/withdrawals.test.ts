import { beforeAll, describe, expect, it } from "vitest";
import db from "../src/database/knex.js";
import { checkSentPayouts } from "../src/controllers/wallet.controller.js";
import { payoutModel } from "../src/models/payout.model.js";
import { settingModel } from "../src/models/setting.model.js";
import { walletModel } from "../src/models/wallet.model.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { checkPayout } from "../src/services/payout.service.js";
import {
  createSignedInAdmin,
  fullPhone,
  loginAsSuperAdmin,
  signUpByPhone,
} from "./helpers/actors.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import { trackForCleanup } from "./helpers/cleanup.js";
import * as data from "./helpers/data.js";
import {
  paystackTransfer,
  planTransfer,
  setTransferStatus,
  signPaystack,
} from "./helpers/paystack.js";

type Rider = Awaited<ReturnType<typeof newRider>>;

let staff: Awaited<ReturnType<typeof createSignedInAdmin>>;
let viewer: Awaited<ReturnType<typeof createSignedInAdmin>>;

const MINUTE = 60_000;

async function saveAccount(owner: { token: string }, body: object) {
  const res = await api.post("/payment-methods").set(auth(owner.token)).send(body);
  expectStatus(res, 201);
  trackForCleanup("paymentMethods", { id: res.body.data.id });
  return res.body.data.id as string;
}

// A rider with money and their own sign-in number saved. local is that number as Paystack sees it.
async function newRider(funds = 0) {
  const rider = await signUpByPhone("rider");
  trackForCleanup("payouts", { userId: rider.userId });
  trackForCleanup("transactions", { userId: rider.userId });
  trackForCleanup("wallets", { userId: rider.userId });
  if (funds > 0) {
    await walletModel.record({
      userId: rider.userId,
      type: "adjustmentCredit",
      direction: "credit",
      amount: funds,
    });
  }
  const accountId = await saveAccount(rider, {
    type: "mobile_money",
    network: "mtn",
    phoneNumber: fullPhone(rider),
  });
  return { ...rider, accountId, local: `0${rider.phoneNumber}` };
}

function withdraw(rider: Rider, amount: number, paymentMethodId = rider.accountId) {
  return api
    .post("/riders/me/withdrawals")
    .set(auth(rider.token))
    .send({ amount, paymentMethodId });
}

async function withdrawn(rider: Rider, amount: number) {
  const res = await withdraw(rider, amount);
  expectStatus(res, 201);
  return payoutModel.findById(res.body.data.id).then((payout) => payout!);
}

function decide(id: string, decision: "approve" | "reject", body?: object, admin = staff) {
  return api.post(`/admin/payouts/${id}/${decision}`).set(auth(admin.token)).send(body);
}

function sendWebhook(event: string, reference: string) {
  const body = JSON.stringify({ event, data: { reference } });
  return api
    .post("/webhooks/paystack")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signPaystack(body))
    .send(body);
}

// The balance, after checking that it's what the ledger adds up to.
async function balanceOf({ userId }: { userId: string }) {
  const wallet = await walletModel.getWallet(userId);
  const ledger = await db("transactions")
    .where({ userId, status: "success" })
    .first(
      db.raw(
        `coalesce(sum(case when direction = 'credit' then amount else -amount end), 0)::float8 as total`,
      ),
    );
  const open = await db("transactions")
    .where({ userId, status: "pending", type: "payout" })
    .first(db.raw(`coalesce(sum(amount), 0)::float8 as total`));
  expect(wallet.balance).toBeCloseTo(ledger.total - open.total, 2);
  return wallet.balance;
}

const statusOf = async (id: string) => (await payoutModel.findById(id))!.status;

beforeAll(async () => {
  const superAdmin = await loginAsSuperAdmin();
  [staff, viewer] = await Promise.all([
    createSignedInAdmin(superAdmin.token, {
      payouts: { read: true, update: true },
      users: { update: true },
    }),
    createSignedInAdmin(superAdmin.token, { payouts: { read: true } }),
  ]);
});

describe("GET /riders/me/withdrawals/options", () => {
  it("shows the balance, limits, fees and which accounts can be used", async () => {
    const rider = await newRider(80);
    const other = await saveAccount(rider, {
      type: "mobile_money",
      network: "vodafone",
      phoneNumber: `+233${data.ghanaPhoneNumber()}`,
    });
    const bank = await saveAccount(rider, {
      type: "bank_account",
      bankCode: "040100",
      bankName: "GCB Bank",
      accountName: rider.fullName,
      accountNumber: "1234567890123",
    });

    const res = await api.get("/riders/me/withdrawals/options").set(auth(rider.token));
    expectStatus(res, 200);
    expect(res.body.data).toMatchObject({
      availableBalance: 80,
      minimumAmount: 5,
      automaticLimit: 200,
      currency: "GHS",
    });
    const byId = new Map<string, Record<string, unknown>>(
      res.body.data.destinations.map((d: { paymentMethodId: string }) => [d.paymentMethodId, d]),
    );
    expect(byId.get(rider.accountId)).toMatchObject({ canWithdraw: true, reason: null, fee: 1 });
    expect(byId.get(other)).toMatchObject({
      canWithdraw: false,
      reason: "Our team has to verify this account before you can withdraw to it",
    });
    expect(byId.get(bank)).toMatchObject({
      canWithdraw: false,
      reason: "Our team has to verify this account before you can withdraw to it",
      fee: 8,
    });
    expect(JSON.stringify(res.body)).not.toContain(rider.phoneNumber);
  });

  it("GET /wallet carries the same limits and fees", async () => {
    const rider = await newRider();
    const res = await api.get("/wallet").set(auth(rider.token));
    expectStatus(res, 200);
    const limits = await settingModel.getValues(["wallet.minTopUp", "wallet.maxTopUp"]);
    expect(res.body.data).toMatchObject({
      topUp: {
        minimumAmount: limits["wallet.minTopUp"],
        maximumAmount: limits["wallet.maxTopUp"],
      },
      withdrawal: {
        minimumAmount: 5,
        automaticLimit: 200,
        fees: { mobileMoney: 1, bankAccount: 8 },
      },
    });
  });
});

describe("POST /riders/me/withdrawals", () => {
  it("sends a small one at once, minus the fee", async () => {
    const rider = await newRider(80);

    const res = await withdraw(rider, 50);
    expectStatus(res, 201);
    expect(res.body.data).toMatchObject({
      status: "paid",
      amount: 50,
      fee: 1,
      netAmount: 49,
      destination: {
        type: "mobile_money",
        details: { network: "mtn", phoneNumber: `****${rider.phoneNumber.slice(-4)}` },
      },
    });
    expect(res.body.data).not.toHaveProperty("providerReference");
    expect(res.body.data).not.toHaveProperty("decidedBy");
    expect(await balanceOf(rider)).toBe(30);

    const payout = (await payoutModel.findById(res.body.data.id))!;
    expect(payout.providerReference).toMatch(/^nfp[0-9a-f]{24}$/);
    expect(paystackTransfer(payout.providerReference!)).toMatchObject({
      amount: 4900,
      recipient: `RCP_${rider.local}`,
      calls: 1,
    });

    await flushActivityLogs();
    const log = await db("activityLogs")
      .where({ action: "withdrawal.request", targetId: payout.id })
      .first();
    expect(log).toBeDefined();
    expect(JSON.stringify(log)).not.toContain(rider.phoneNumber);
  });

  it("refuses less than the minimum, more than the balance and other people's accounts", async () => {
    const [rider, stranger] = await Promise.all([newRider(20), newRider()]);

    const low = await withdraw(rider, 4.99);
    expectStatus(low, 400);
    expect(low.body.error).toBe("Amount must be at least GHS 5");
    const high = await withdraw(rider, 20.01);
    expectStatus(high, 409);
    expect(high.body.error).toBe("Insufficient wallet balance");
    expectStatus(await withdraw(rider, 10, stranger.accountId), 404);
    expectStatus(await withdraw(rider, 10.001), 400);
    expect(await balanceOf(rider)).toBe(20);
  });

  it("doesn't touch money held for a trip", async () => {
    const rider = await newRider(30);
    await db.transaction((trx) => walletModel.hold(trx, rider.userId, 20));

    expectStatus(await withdraw(rider, 11), 409);
    expectStatus(await withdraw(rider, 10), 201);
  });

  it("needs another account verified by staff first", async () => {
    const rider = await newRider(50);
    const phoneNumber = `+233${data.ghanaPhoneNumber()}`;
    const other = await saveAccount(rider, { type: "mobile_money", network: "mtn", phoneNumber });

    const refused = await withdraw(rider, 10, other);
    expectStatus(refused, 409);
    expect(refused.body.error).toMatch(/has to verify this account/);

    await api
      .patch(`/admin/payment-methods/${other}`)
      .set(auth(staff.token))
      .send({ verificationStatus: "verified" })
      .expect(200);
    const res = await withdraw(rider, 10, other);
    expectStatus(res, 201);
    expect(res.body.data.status).toBe("paid");
  });

  it("refuses a frozen wallet", async () => {
    const rider = await newRider(50);
    await db("wallets").where({ userId: rider.userId }).update({ status: "frozen" });
    expectStatus(await withdraw(rider, 10), 423);
    expect(await balanceOf(rider)).toBe(50);
  });

  it("is for riders only", async () => {
    const driver = await signUpByPhone("driver");
    const res = await api
      .post("/riders/me/withdrawals")
      .set(auth(driver.token))
      .send({ amount: 10, paymentMethodId: "00000000-0000-4000-8000-000000000000" });
    expectStatus(res, 403);
    expect(res.body.error).toBe("Only riders can withdraw here");
    expectStatus(await api.get("/riders/me/withdrawals"), 401);
  });

  it("waits for staff above the limit, also when it's split into small ones", async () => {
    const rider = await newRider(600);
    const first = await withdraw(rider, 150);
    expectStatus(first, 201);
    expect(first.body.data.status).toBe("paid");

    const second = await withdraw(rider, 60);
    expectStatus(second, 201);
    expect(second.body.data).toMatchObject({ status: "pending", decidedAt: null });
    expect(await balanceOf(rider)).toBe(390);

    const third = await withdraw(rider, 10);
    expectStatus(third, 409);
    expect(third.body.error).toBe("You already have a payout waiting to be paid");
  });

  it("lets only one of several simultaneous requests through", async () => {
    const rider = await newRider(500);
    planTransfer(rider.local, "pending");

    const answers = await Promise.all([1, 2, 3, 4].map(() => withdraw(rider, 100)));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await balanceOf(rider)).toBe(400);
  });
});

describe("how a transfer ends", () => {
  it.each(["badAccount", "refused", "failed"] as const)(
    "gives the money back when it's refused (%s)",
    async (plan) => {
      const rider = await newRider(50);
      planTransfer(rider.local, plan);

      const res = await withdraw(rider, 20);
      expectStatus(res, 201);
      expect(res.body.data).toMatchObject({
        status: "failed",
        note: "The payment couldn't be completed, so the money is back in your wallet.",
      });
      expect(await balanceOf(rider)).toBe(50);
      expect((await payoutModel.findById(res.body.data.id))!.failureReason).toMatch(/Paystack/);
    },
  );

  it("keeps it open when the answer is lost, then finds out it was paid", async () => {
    const rider = await newRider(50);
    planTransfer(rider.local, "lostAnswer");

    const payout = await withdrawn(rider, 20);
    expect(payout.status).toBe("approved");
    expect(await balanceOf(rider)).toBe(30);

    await db("payouts")
      .where({ id: payout.id })
      .update({ decidedAt: new Date(Date.now() - 6 * MINUTE) });
    await checkSentPayouts("checkSentWithdrawals", rider);
    expect(await statusOf(payout.id)).toBe("paid");
    expect(await balanceOf(rider)).toBe(30);
    expect(paystackTransfer(payout.providerReference!)!.calls).toBe(1);
  });

  it("gives up on one the gateway never got only after a day", async () => {
    const rider = await newRider(50);
    planTransfer(rider.local, "neverArrived");
    const payout = await withdrawn(rider, 20);

    expect((await checkPayout(payout)).changed).toBe(false);
    expect(await balanceOf(rider)).toBe(30);

    const decidedAt = new Date(Date.now() - 25 * 60 * MINUTE);
    const settled = await checkPayout({ ...payout, decidedAt });
    expect(settled).toMatchObject({ changed: true, payout: { status: "failed" } });
    expect(await balanceOf(rider)).toBe(50);
  });

  it("settles once from the webhook, however many arrive", async () => {
    const rider = await newRider(50);
    planTransfer(rider.local, "pending");
    const payout = await withdrawn(rider, 20);
    const reference = payout.providerReference!;

    // The event is only a nudge: Paystack itself still says pending.
    expectStatus(await sendWebhook("transfer.success", reference), 200);
    expect(await statusOf(payout.id)).toBe("approved");

    setTransferStatus(reference, "success");
    const answers = await Promise.all(
      [1, 2, 3].map(() => sendWebhook("transfer.success", reference)),
    );
    for (const res of answers) expectStatus(res, 200);
    expect(await statusOf(payout.id)).toBe("paid");
    expect(await balanceOf(rider)).toBe(30);

    await flushActivityLogs();
    expect(
      await db("activityLogs").where({ action: "payout.paid", targetId: payout.id }),
    ).toHaveLength(1);
  });

  it("credits the wallet when the bank sends a paid one back, once", async () => {
    const rider = await newRider(50);
    const payout = await withdrawn(rider, 20);
    expect(payout.status).toBe("paid");

    setTransferStatus(payout.providerReference!, "reversed");
    await Promise.all(
      [1, 2, 3].map(() => sendWebhook("transfer.reversed", payout.providerReference!)),
    );
    expect(await statusOf(payout.id)).toBe("failed");
    expect(await balanceOf(rider)).toBe(50);
    const credits = await db("transactions").where({
      userId: rider.userId,
      note: "A withdrawal was returned",
    });
    expect(credits).toHaveLength(1);
  });
});

describe("cancelling", () => {
  it("gives a waiting one back; one that was sent can't be cancelled", async () => {
    const [rider, stranger] = await Promise.all([newRider(500), newRider()]);
    const payout = await withdrawn(rider, 300);
    const cancel = (who: Rider, id: string) =>
      api.post(`/riders/me/withdrawals/${id}/cancel`).set(auth(who.token));

    expectStatus(await cancel(stranger, payout.id), 404);
    const res = await cancel(rider, payout.id);
    expectStatus(res, 200);
    expect(res.body.data.status).toBe("cancelled");
    expect(await balanceOf(rider)).toBe(500);

    const sent = await withdrawn(rider, 50);
    expectStatus(await cancel(rider, sent.id), 409);

    const list = await api.get("/riders/me/withdrawals").set(auth(rider.token));
    expectStatus(list, 200);
    expect(list.body.data.items.map((p: { id: string }) => p.id)).toEqual([sent.id, payout.id]);
  });
});

describe("asking again while the last one is being cancelled", () => {
  it("ends in a new one or a 409, never a deadlock", async () => {
    const rider = await newRider(900);
    // Straight to the model: the race is in its locks, and the route's rate limit would cut the rounds short.
    const ask = () =>
      payoutModel.request({
        userId: rider.userId,
        paymentMethodId: rider.accountId,
        destination: { type: "mobile_money", displayName: "MTN", name: "Test", details: {} },
        amount: 250,
        fee: 1,
      });

    let open = await ask();
    for (let round = 0; round < 15; round++) {
      const [cancelled, again] = await Promise.allSettled([
        payoutModel.cancel(open.id, rider.userId),
        ask(),
      ]);
      expect(cancelled.status).toBe("fulfilled");
      if (again.status === "rejected") expect(again.reason).toMatchObject({ statusCode: 409 });
      open = again.status === "fulfilled" ? again.value : await ask();
    }
    expect(await balanceOf(rider)).toBe(650);
  });
});

describe("staff decisions", () => {
  it("approve sends it, once, even when two admins do it together", async () => {
    const rider = await newRider(500);
    const payout = await withdrawn(rider, 300);

    const answers = await Promise.all([decide(payout.id, "approve"), decide(payout.id, "approve")]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const approved = answers.find((r) => r.status === 200)!.body.data;
    expect(approved).toMatchObject({
      status: "paid",
      decidedBy: staff.userId,
      provider: "paystack",
      netAmount: 299,
    });
    expect(paystackTransfer(approved.providerReference)!.calls).toBe(1);
    expect(await balanceOf(rider)).toBe(200);
  });

  it("reject needs a reason and gives the money back", async () => {
    const rider = await newRider(500);
    const payout = await withdrawn(rider, 300);

    expectStatus(await decide(payout.id, "reject", {}), 400);
    const res = await decide(payout.id, "reject", { note: "The account name doesn't match" });
    expectStatus(res, 200);
    expect(await balanceOf(rider)).toBe(500);
    expectStatus(await decide(payout.id, "approve"), 409);

    const list = await api.get("/riders/me/withdrawals").set(auth(rider.token));
    expect(list.body.data.items[0]).toMatchObject({
      status: "rejected",
      note: "The account name doesn't match",
    });
  });

  it("a cancel racing an approve ends in exactly one of them", async () => {
    const rider = await newRider(500);
    const payout = await withdrawn(rider, 300);

    const [approve, cancel] = await Promise.all([
      decide(payout.id, "approve"),
      api.post(`/riders/me/withdrawals/${payout.id}/cancel`).set(auth(rider.token)),
    ]);
    expect([approve.status, cancel.status].sort()).toEqual([200, 409]);
    const paid = approve.status === 200;
    expect(await statusOf(payout.id)).toBe(paid ? "paid" : "cancelled");
    expect(await balanceOf(rider)).toBe(paid ? 200 : 500);
  });

  it("won't approve for a frozen wallet, and pays the account as it was when asked", async () => {
    const rider = await newRider(500);
    const payout = await withdrawn(rider, 300);
    await db("wallets").where({ userId: rider.userId }).update({ status: "frozen" });
    expectStatus(await decide(payout.id, "approve"), 423);
    expect(await statusOf(payout.id)).toBe("pending");

    await db("wallets").where({ userId: rider.userId }).update({ status: "active" });
    await db("paymentMethods").where({ id: rider.accountId }).del();
    const res = await decide(payout.id, "approve");
    expectStatus(res, 200);
    expect(paystackTransfer(res.body.data.providerReference)!.recipient).toBe(`RCP_${rider.local}`);
  });

  it("won't approve one to an account staff rejected since", async () => {
    const rider = await newRider(500);
    const payout = await withdrawn(rider, 300);
    await api
      .patch(`/admin/payment-methods/${rider.accountId}`)
      .set(auth(staff.token))
      .send({ verificationStatus: "failed" })
      .expect(200);

    const res = await decide(payout.id, "approve");
    expectStatus(res, 409);
    expect(res.body.error).toBe("Staff rejected this account: reject the payout instead");
    expect(await statusOf(payout.id)).toBe("pending");
  });

  it("needs payouts: update, and a payout that exists", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expectStatus(await decide(id, "approve", undefined, viewer), 403);
    expectStatus(await decide(id, "approve"), 404);
    expectStatus(await decide(id, "reject", { note: "No such payout" }), 404);
  });
});
