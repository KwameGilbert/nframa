import { describe, expect, it, vi } from "vitest";
import db from "../src/database/knex.js";
import { emitToUser } from "../src/services/socket.service.js";
import { tripModel } from "../src/models/trip.model.js";
import { api, auth, expectStatus } from "./helpers/api.js";
import { forcePaystackResult, paystackRequestFor, signPaystack } from "./helpers/paystack.js";
import {
  bookableCommute,
  bookingRider,
  expectHoldsMatchTrips,
  requestTrip,
  tomorrow,
  walletOf,
} from "./helpers/trips.js";

import { addDays, today } from "../src/utils/tripTime.js";

type Rider = Awaited<ReturnType<typeof bookingRider>>;
type Commute = Awaited<ReturnType<typeof bookableCommute>>["commute"];
interface TripBody {
  id: string;
  status: string;
  totalAmount: number;
}

async function book(rider: Rider, commute: Commute, body: Record<string, unknown> = {}) {
  const res = await requestTrip(rider, commute, { paymentMethod: "mobile_money", ...body });
  expectStatus(res, 201);
  return res.body.data as TripBody;
}

function pay(rider: { token: string }, body: Record<string, unknown>) {
  return api.post("/trip-payments").set(auth(rider.token)).send(body);
}

async function payFor(rider: Rider, trips: TripBody[]): Promise<string> {
  const res = await pay(rider, { tripIds: trips.map((t) => t.id) });
  expectStatus(res, 201);
  return res.body.data.reference;
}

function verify(rider: { token: string }, reference: string) {
  return api.post(`/trip-payments/${reference}/verify`).set(auth(rider.token));
}

function webhook(reference: string) {
  const body = JSON.stringify({ event: "charge.success", data: { reference } });
  return api
    .post("/webhooks/paystack")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signPaystack(body))
    .send(body);
}

const eventsTo = (userId: string) =>
  vi
    .mocked(emitToUser)
    .mock.calls.filter(([to, event]) => to === userId && event.startsWith("trip:"))
    .map(([, event]) => event);

// The top-up notices in a user's inbox, which is where the money a payment had left over is announced.
const topUpNotices = (userId: string) =>
  db("notifications").where({ userId, type: "wallet.topUp" });

const statusOf = async (id: string) => (await tripModel.findById(id))?.status;

// A trip paid by mobile money, by a rider whose wallet was empty.
async function paidTrip(options: Parameters<typeof bookableCommute>[0] = {}) {
  const [{ driver, commute }, rider] = await Promise.all([
    bookableCommute(options),
    bookingRider(0),
  ]);
  const trip = await book(rider, commute);
  const reference = await payFor(rider, [trip]);
  const res = await verify(rider, reference);
  expectStatus(res, 200);
  return { driver, commute, rider, trip, reference, verified: res.body.data };
}

describe("booking with a direct payment", () => {
  it("creates an unpaid trip with an empty wallet, and the driver never hears of it", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);

    const res = await requestTrip(rider, commute, { paymentMethod: "mobile_money" });

    expectStatus(res, 201);
    expect(res.body.message).toBe("Trip created, waiting for payment");
    const { id } = res.body.data;
    expect(res.body.data).toMatchObject({
      status: "awaiting_payment",
      paymentMethod: "mobile_money",
      paidAt: null,
      heldAmount: 0,
    });
    const minutes = (Date.parse(res.body.data.expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(13);
    expect(minutes).toBeLessThanOrEqual(15);

    expect(eventsTo(driver.userId)).toEqual([]);
    for (const [method, path] of [
      ["get", `/trips/${id}`],
      ["post", `/trips/${id}/accept`],
      ["post", `/trips/${id}/decline`],
      ["post", `/trips/${id}/cancel`],
    ] as const) {
      expectStatus(await api[method](path).set(auth(driver.token)), 404);
    }
    const [list, manifest, own] = await Promise.all([
      api.get("/trips").set(auth(driver.token)),
      api.get(`/commutes/${commute.id}/trips?date=${tomorrow()}`).set(auth(driver.token)),
      api.get("/trips").set(auth(rider.token)),
    ]);
    expect(list.body.data.items).toEqual([]);
    expect(manifest.body.data.items).toEqual([]);
    expect(own.body.data.items).toMatchObject([{ id, status: "awaiting_payment" }]);
  });

  it("stays invisible to the driver once cancelled or expired unpaid", async () => {
    const [{ driver, commute }, a, b] = await Promise.all([
      bookableCommute(),
      bookingRider(0),
      bookingRider(0),
    ]);
    const [cancelled, expired] = await Promise.all([book(a, commute), book(b, commute)]);
    expectStatus(await api.post(`/trips/${cancelled.id}/cancel`).set(auth(a.token)), 200);
    await db("trips")
      .where({ id: expired.id })
      .update({ expiresAt: new Date(Date.now() - 1000) });
    const seen = await api.get(`/trips/${expired.id}`).set(auth(b.token));
    expect(seen.body.data.status).toBe("expired");

    const past = await api.get("/trips?when=past").set(auth(driver.token));
    expect(past.body.data.items).toEqual([]);
    expect(eventsTo(driver.userId)).toEqual([]);
  });

  it("still books from the wallet by default, and still needs the balance", async () => {
    const [{ commute }, poor, funded] = await Promise.all([
      bookableCommute(),
      bookingRider(0),
      bookingRider(500),
    ]);
    const refused = await requestTrip(poor, commute);
    expectStatus(refused, 409);
    expect(refused.body.error).toBe("Insufficient wallet balance");

    const res = await requestTrip(funded, commute);
    expectStatus(res, 201);
    expect(res.body.data).toMatchObject({ status: "pending", paymentMethod: "wallet" });
  });
});

describe("paying", () => {
  it("turns the trip into a request the driver sees, with its total held", async () => {
    const { driver, rider, trip, reference, verified } = await paidTrip();

    expect(verified).toEqual({
      reference,
      status: "success",
      amount: trip.totalAmount,
      currency: "GHS",
      trips: [{ id: trip.id, status: "pending" }],
    });
    expect(await walletOf(rider.userId)).toEqual({
      balance: trip.totalAmount,
      heldAmount: trip.totalAmount,
    });
    await expectHoldsMatchTrips(rider.userId);
    await vi.waitFor(() => expect(eventsTo(driver.userId)).toEqual(["trip:requested"]));
    expect(eventsTo(rider.userId)).toEqual(["trip:paid"]);

    // Accepting must not hold the money a second time.
    expectStatus(await api.post(`/trips/${trip.id}/accept`).set(auth(driver.token)), 200);
    expect(await tripModel.findById(trip.id)).toMatchObject({
      status: "accepted",
      heldAmount: trip.totalAmount,
    });
    await expectHoldsMatchTrips(rider.userId);
  });

  it("accepts at once when the driver auto-accepts", async () => {
    const { rider, verified } = await paidTrip({ autoAccept: true });
    expect(verified.trips[0].status).toBe("accepted");
    await expectHoldsMatchTrips(rider.userId);
  });

  it("covers several trips with one payment, settled by the webhook", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trips = [
      await book(rider, commute),
      await book(rider, commute, { tripDate: addDays(today(), 2) }),
    ];

    const res = await pay(rider, { tripIds: trips.map((t) => t.id) });

    expectStatus(res, 201);
    const total = Math.round((trips[0].totalAmount + trips[1].totalAmount) * 100) / 100;
    const { reference } = res.body.data;
    expect(res.body.data).toEqual({
      reference,
      authorizationUrl: `https://checkout.paystack.test/${reference}`,
      method: "page",
      accessCode: `access-${reference}`,
      amount: total,
      currency: "GHS",
      tripIds: trips.map((t) => t.id),
    });
    expect(paystackRequestFor(reference)?.amount).toBe(Math.round(total * 100));

    expectStatus(await webhook(reference), 200);
    for (const trip of trips) expect(await statusOf(trip.id)).toBe("pending");
    expect(await walletOf(rider.userId)).toEqual({ balance: total, heldAmount: total });
    await vi.waitFor(() =>
      expect(eventsTo(driver.userId)).toEqual(["trip:requested", "trip:requested"]),
    );
  });

  it("still announces a trip that went through when another of the payment breaks", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const good = await book(rider, commute);
    const bad = await book(rider, commute, { tripDate: addDays(today(), 2) });
    const reference = await payFor(rider, [good, bad]);
    const real = tripModel.confirmPaid.bind(tripModel);
    const spy = vi.spyOn(tripModel, "confirmPaid").mockImplementation((id, options) => {
      if (id === bad.id) throw new Error("connection lost");
      return real(id, options);
    });
    try {
      expectStatus(await webhook(reference), 500);
    } finally {
      spy.mockRestore();
    }
    expect(eventsTo(driver.userId)).toEqual(["trip:requested"]);

    expectStatus(await webhook(reference), 200);
    expect(await statusOf(bad.id)).toBe("pending");
    await vi.waitFor(() => expect(eventsTo(driver.userId)).toHaveLength(2));
    await expectHoldsMatchTrips(rider.userId);
  });

  it("keeps a second payment for the same trip in the wallet, and says so", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const [first, second] = [await payFor(rider, [trip]), await payFor(rider, [trip])];

    expectStatus(await verify(rider, first), 200);
    expect(await topUpNotices(rider.userId)).toEqual([]);
    expectStatus(await verify(rider, second), 200);

    expect(await walletOf(rider.userId)).toEqual({
      balance: Math.round(trip.totalAmount * 200) / 100,
      heldAmount: trip.totalAmount,
    });
    await vi.waitFor(async () => {
      const notices = await topUpNotices(rider.userId);
      expect(notices).toHaveLength(1);
      expect(notices[0].body).toContain(trip.totalAmount.toFixed(2));
    });
  });

  it("reports a declined payment, and lets the rider pay again", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const first = await payFor(rider, [trip]);
    forcePaystackResult(first, { status: "failed" });
    const declined = await verify(rider, first);
    expect(declined.body.data).toMatchObject({
      status: "declined",
      trips: [{ id: trip.id, status: "awaiting_payment" }],
    });

    const second = await payFor(rider, [trip]);
    expect((await verify(rider, second)).body.data.trips[0].status).toBe("pending");
  });

  it("settles once when the webhook and the app confirm together", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const reference = await payFor(rider, [trip]);

    const results = await Promise.all([
      webhook(reference),
      verify(rider, reference),
      webhook(reference),
      verify(rider, reference),
    ]);

    for (const res of results) expectStatus(res, 200);
    expect(await walletOf(rider.userId)).toEqual({
      balance: trip.totalAmount,
      heldAmount: trip.totalAmount,
    });
    await vi.waitFor(() => expect(eventsTo(driver.userId)).toEqual(["trip:requested"]));
  });

  it("finishes the trips when an earlier confirmation credited the money but got no further", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const reference = await payFor(rider, [trip]);
    const { walletModel } = await import("../src/models/wallet.model.js");
    await walletModel.settleTopUp(reference);
    expect(await statusOf(trip.id)).toBe("awaiting_payment");

    expectStatus(await webhook(reference), 200);
    expect(await statusOf(trip.id)).toBe("pending");
  });
});

describe("money back", () => {
  const free = (amount: number) => ({ balance: amount, heldAmount: 0 });

  it.each(["rider cancels", "driver declines", "driver cancels after accepting"])(
    "goes to the wallet when the %s",
    async (how) => {
      const { driver, rider, trip } = await paidTrip();
      if (how === "rider cancels") {
        expectStatus(await api.post(`/trips/${trip.id}/cancel`).set(auth(rider.token)), 200);
      } else if (how === "driver declines") {
        expectStatus(await api.post(`/trips/${trip.id}/decline`).set(auth(driver.token)), 200);
      } else {
        expectStatus(await api.post(`/trips/${trip.id}/accept`).set(auth(driver.token)), 200);
        expectStatus(await api.post(`/trips/${trip.id}/cancel`).set(auth(driver.token)), 200);
      }
      expect(await walletOf(rider.userId)).toEqual(free(trip.totalAmount));
    },
  );

  it("goes to the wallet when the driver never answers, by the time the rider looks", async () => {
    const { rider, trip } = await paidTrip();
    await db("trips")
      .where({ id: trip.id })
      .update({ expiresAt: new Date(Date.now() - 1000) });

    const [wallet, again] = await Promise.all([
      api.get("/wallet").set(auth(rider.token)),
      api.get("/wallet").set(auth(rider.token)),
    ]);

    expectStatus(wallet, 200);
    expectStatus(again, 200);
    expect(await walletOf(rider.userId)).toEqual(free(trip.totalAmount));
    expect(await tripModel.findById(trip.id)).toMatchObject({ status: "expired", heldAmount: 0 });
  });

  it("goes to the wallet when the trip was cancelled before the payment came in", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const reference = await payFor(rider, [trip]);
    expectStatus(await api.post(`/trips/${trip.id}/cancel`).set(auth(rider.token)), 200);

    const res = await verify(rider, reference);

    expect(res.body.data).toMatchObject({
      status: "success",
      trips: [{ id: trip.id, status: "cancelled" }],
    });
    expect(await walletOf(rider.userId)).toEqual(free(trip.totalAmount));
    expect(eventsTo(driver.userId)).toEqual([]);
  });

  it("goes to the wallet when the driver went offline before the payment came in", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const reference = await payFor(rider, [trip]);
    await db("carOwnerProfiles").where({ userId: driver.userId }).update({ isOnline: false });

    const res = await verify(rider, reference);

    expect(res.body.data.trips).toEqual([{ id: trip.id, status: "cancelled" }]);
    expect(await tripModel.findById(trip.id)).toMatchObject({
      cancelledBy: "system",
      cancellationReason: "This commute is not taking bookings",
    });
    expect(await walletOf(rider.userId)).toEqual(free(trip.totalAmount));
    // Announced just after the response.
    await vi.waitFor(() => expect(eventsTo(rider.userId)).toEqual(["trip:cancelled"]));
    expect(eventsTo(driver.userId)).toEqual([]);
  });

  it("goes to the wallet when the driver changed the commute before the payment came in", async () => {
    const [{ driver, commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    const reference = await payFor(rider, [trip]);

    // An unpaid trip the driver can't see doesn't block the edit; it's cancelled by it.
    const edit = await api
      .patch(`/commutes/${commute.id}`)
      .set(auth(driver.token))
      .send({ departureTime: "09:45" });
    expectStatus(edit, 200);
    expect(await statusOf(trip.id)).toBe("cancelled");
    await vi.waitFor(() => expect(eventsTo(rider.userId)).toEqual(["trip:cancelled"]));

    expectStatus(await verify(rider, reference), 200);
    expect(await walletOf(rider.userId)).toEqual(free(trip.totalAmount));
  });
});

describe("who can pay for what", () => {
  it("refuses drivers, other riders' trips and payments, and trips already paid", async () => {
    const [{ driver, rider, trip, reference }, other] = await Promise.all([
      paidTrip(),
      bookingRider(0),
    ]);
    const body = { tripIds: [trip.id] };

    expectStatus(await pay(driver, body), 403);
    expectStatus(await pay(other, body), 409);
    expectStatus(await pay(rider, body), 409);
    expectStatus(await verify(other, reference), 404);
  });

  it("refuses to take money for a frozen wallet", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const trip = await book(rider, commute);
    await db("wallets")
      .insert({ userId: rider.userId, status: "frozen" })
      .onConflict("userId")
      .merge();

    expectStatus(await pay(rider, { tripIds: [trip.id] }), 423);
    expectStatus(
      await requestTrip(rider, commute, {
        paymentMethod: "mobile_money",
        tripDate: addDays(today(), 2),
      }),
      423,
    );
  });

  it("rejects bodies without a proper list of trips, and unknown ways to pay", async () => {
    const [{ commute }, rider] = await Promise.all([bookableCommute(), bookingRider(0)]);
    const id = "3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34";
    for (const body of [{}, { tripIds: [] }, { tripIds: [id, id] }, { tripIds: ["abc"] }]) {
      expectStatus(await pay(rider, body), 400);
    }
    expectStatus(await requestTrip(rider, commute, { paymentMethod: "cash" }), 400);
  });
});
