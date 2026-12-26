import { beforeAll, describe, expect, it } from "vitest";
import db from "../src/database/knex.js";
import { tripModel } from "../src/models/trip.model.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { addDays, today } from "../src/utils/tripTime.js";
import { settingModel } from "../src/models/setting.model.js";
import { api, auth, expectError, expectStatus } from "./helpers/api.js";
import { createSignedInAdmin, loginAsSuperAdmin } from "./helpers/actors.js";
import {
  bookableCommute,
  bookingRider,
  requestTrip,
  tomorrow,
  walletOf,
  type TestCommute,
} from "./helpers/trips.js";

type Viewer = { token: string; userId: string };

let editor: Awaited<ReturnType<typeof createSignedInAdmin>>; // users: update

// A start far from everything else in the database (northern Ghana), so the search's first page is this
// test's commute alone and no other test's commutes push it off.
function remoteRoute() {
  const lat = Number((9 + Math.random() * 2).toFixed(6));
  const lng = Number((-2.5 + Math.random() * 2.5).toFixed(6));
  return {
    startAddress: "Tamale Central Market, Tamale",
    startLat: lat,
    startLng: lng,
    endAddress: "Bolgatanga Road, Tamale",
    endLat: Number((lat + 10 / 111.32).toFixed(6)),
    endLng: lng,
  };
}

function goOnline(driver: Viewer, isOnline: boolean) {
  return api.patch(`/driver/${driver.userId}`).set(auth(driver.token)).send({ isOnline });
}

async function listedDates(rider: Viewer, commute: TestCommute) {
  const res = await api
    .get("/trips/available")
    .set(auth(rider.token))
    .query({ lat: commute.startLat, lng: commute.startLng, limit: 100 });
  expectStatus(res, 200);
  return res.body.data.items
    .filter((item: { commuteId: string }) => item.commuteId === commute.id)
    .map((item: { tripDate: string }) => item.tripDate);
}

async function requested(rider: Viewer, commute: TestCommute, body = {}) {
  const res = await requestTrip(rider, commute, body);
  expectStatus(res, 201);
  return res.body.data as { id: string; status: string; totalAmount: number };
}

const statusOf = async (id: string) => (await tripModel.findById(id))?.status;

beforeAll(async () => {
  const superAdmin = await loginAsSuperAdmin();
  editor = await createSignedInAdmin(superAdmin.token, { users: { read: true, update: true } });
});

describe("an offline driver", () => {
  it("has none of their commutes listed for any date, until they go online again", async () => {
    const { driver, commute } = await bookableCommute({ ...remoteRoute(), online: false });
    const rider = await bookingRider();

    expect(await listedDates(rider, commute)).toEqual([]);

    expectStatus(await goOnline(driver, true), 200);
    const window = await settingModel.getValue("trips.bookingWindowDays");
    const dates = await listedDates(rider, commute);
    expect(dates).toContain(tomorrow());
    expect(dates).toContain(addDays(today(), window));
  });

  it("can't be requested, even by a rider who already knows the commute", async () => {
    const { commute } = await bookableCommute({ online: false });
    const { commute: auto } = await bookableCommute({ online: false, autoAccept: true });
    const rider = await bookingRider();

    expectError(await requestTrip(rider, commute), 409, "This commute is not taking bookings");
    expectError(await requestTrip(rider, auto), 409, "This commute is not taking bookings");
  });

  it("can't accept a request still pending from before they went offline", async () => {
    const { driver, commute } = await bookableCommute();
    const rider = await bookingRider();
    const trip = await requested(rider, commute);

    // Set straight in the database: through the API, going offline would have declined it first.
    await db("carOwnerProfiles").where({ userId: driver.userId }).update({ isOnline: false });
    expectError(
      await api.post(`/trips/${trip.id}/accept`).set(auth(driver.token)),
      409,
      "This commute is not taking bookings",
    );
    expect(await statusOf(trip.id)).toBe("pending");
  });
});

describe("going offline", () => {
  it("declines pending requests with a reason but keeps accepted trips, hold and all", async () => {
    const { driver, commute } = await bookableCommute();
    const [waiting, booked] = await Promise.all([bookingRider(), bookingRider()]);
    const pending = await requested(waiting, commute);
    const accepted = await requested(booked, commute);
    expectStatus(await api.post(`/trips/${accepted.id}/accept`).set(auth(driver.token)), 200);
    const heldBefore = (await walletOf(booked.userId)).heldAmount;

    expectStatus(await goOnline(driver, false), 200);

    const declined = await tripModel.findById(pending.id);
    expect(declined).toMatchObject({
      status: "declined",
      cancelledBy: "driver",
      cancellationReason: "The driver isn't taking bookings right now",
    });
    expect(await statusOf(accepted.id)).toBe("accepted");
    expect((await walletOf(booked.userId)).heldAmount).toBe(heldBefore);

    await flushActivityLogs();
    const logged = await db("activityLogs").where({ action: "trip.decline", targetId: pending.id });
    expect(logged).toHaveLength(1);
  });

  it("declines nothing when the driver was already offline", async () => {
    const { driver, commute } = await bookableCommute();
    const rider = await bookingRider();
    const trip = await requested(rider, commute);
    // Offline without the sweep (set directly), then the app saves "offline" again.
    await db("carOwnerProfiles").where({ userId: driver.userId }).update({ isOnline: false });

    expectStatus(await goOnline(driver, false), 200);
    expect(await statusOf(trip.id)).toBe("pending");
  });

  it("also declines pending requests when saved through PATCH /users/:id", async () => {
    const { driver, commute } = await bookableCommute();
    const rider = await bookingRider();
    const trip = await requested(rider, commute);

    const res = await api
      .patch(`/users/${driver.userId}`)
      .set(auth(editor.token))
      .send({ profile: { isOnline: false } });
    expectStatus(res, 200);
    expect(await statusOf(trip.id)).toBe("declined");
  });
});
