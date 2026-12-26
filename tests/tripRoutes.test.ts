import { describe, expect, it, vi } from "vitest";
import db from "../src/database/knex.js";
import { settingModel } from "../src/models/setting.model.js";
import { refreshCommuteRoutes } from "../src/services/commuteRoutes.service.js";
import { getGoogleRoute } from "../src/services/google.service.js";
import { encodeLine, type Point } from "../src/services/geo.js";
import { flushActivityLogs } from "../src/services/activityLog.service.js";
import { api, auth, expectError, expectStatus } from "./helpers/api.js";
import { roadKey, roads } from "./helpers/roads.js";
import {
  addCommute,
  bookableCommute,
  bookingRider,
  eastOf,
  expectHoldsMatchTrips,
  northOf,
  remoteSpot,
  requestTrip,
  tomorrow,
  type TestCommute,
} from "./helpers/trips.js";

// Riders' stops against the road a commute really follows: 10 km east, then 10 km north, so the corner is 7 km from
// the straight line between the ends, and the middle of that line is 5 km from the road.

const at = (point: Point, address = "Roadside stop, Tamale") => ({ ...point, address });

function bentRoad(start: Point = remoteSpot()) {
  const corner = eastOf(start, 10);
  const end = northOf(corner, 10);
  roads.set(roadKey(start), [start, corner, end]);
  return {
    start,
    corner,
    end,
    fields: {
      startAddress: "Tamale Central Market, Tamale",
      startLat: start.lat,
      startLng: start.lng,
      endAddress: "Savelugu Road, Tamale",
      endLat: end.lat,
      endLng: end.lng,
    },
  };
}

const find = (rider: { token: string }, from: Point, to: Point, query = {}) =>
  api
    .get("/trips/available")
    .set(auth(rider.token))
    .query({ ...from, toLat: to.lat, toLng: to.lng, date: tomorrow(), ...query });

const quote = (rider: { token: string }, commute: TestCommute, pickup: Point, dropoff: Point) =>
  api
    .post("/trips/quote")
    .set(auth(rider.token))
    .send({
      commuteId: commute.id,
      tripDate: tomorrow(),
      pickup: at(pickup),
      dropoff: at(dropoff),
    });

type Item = {
  commuteId: string;
  tripDate: string;
  routeLine: string;
  ride: { totalAmount: number };
};
const itemFor = (body: { data: { items: Item[] } }, commute: TestCommute) =>
  body.data.items.find((item) => item.commuteId === commute.id && item.tripDate === tomorrow());

describe("commute roads", () => {
  it("saves the road when a commute is created and again when it moves, for its driver to draw", async () => {
    const road = bentRoad();
    const { driver, commute } = await bookableCommute(road.fields);
    const line = encodeLine([road.start, road.corner, road.end]);
    expect(commute).toMatchObject({ routeLine: line });
    for (const hidden of ["routeSavedAt", "routeSouth", "routeWest", "routeNorth", "routeEast"]) {
      expect(commute).not.toHaveProperty(hidden);
    }
    const saved = await db("driverCommutes").where({ id: commute.id }).first();
    expect(saved.routeSavedAt).toBeInstanceOf(Date);
    expect(Number(saved.routeEast)).toBeCloseTo(road.corner.lng, 4);
    expect(Number(saved.routeSouth)).toBeCloseTo(road.start.lat, 4);

    const moved = bentRoad();
    const res = await api
      .patch(`/commutes/${commute.id}`)
      .set(auth(driver.token))
      .send(moved.fields);
    expectStatus(res, 200);
    expect(res.body.data.routeLine).toBe(encodeLine([moved.start, moved.corner, moved.end]));

    // Sending the form back unchanged doesn't fetch the road again, and the audit trail never keeps it.
    roads.delete(roadKey(moved.start));
    const same = await api
      .patch(`/commutes/${commute.id}`)
      .set(auth(driver.token))
      .send(moved.fields);
    expect(same.body.data.routeLine).toBe(res.body.data.routeLine);
    await flushActivityLogs();
    const [log] = await db("activityLogs")
      .where({ targetId: commute.id, action: "commute.update" })
      .orderBy("createdAt", "desc");
    expect(log.after.routeLine).toBe("[REDACTED]");
  });

  it("keeps a commute bookable along the straight line while its road isn't known", async () => {
    const start = remoteSpot();
    const { fields } = bentRoad(start);
    roads.delete(roadKey(start));
    const { commute } = await bookableCommute(fields);
    expect(commute).toMatchObject({ routeLine: null });
    const rider = await bookingRider();
    const middle = northOf(eastOf(start, 5), 5);
    const res = await quote(rider, commute, middle, northOf(eastOf(start, 10), 10));
    expectStatus(res, 200);
    expect(res.body.data.pickup.walkMeters).toBeLessThan(50);
  });
});

describe("GET /trips/available with a destination", () => {
  it("finds drivers whose road passes both places in order, wherever they start", async () => {
    const road = bentRoad();
    const { driver, commute } = await bookableCommute(road.fields);
    // Same ends, straight line: it never goes near the corner.
    const straight = await addCommute(driver, {
      ...road.fields,
      startLat: northOf(road.start, 0.01).lat,
    });
    const rider = await bookingRider();
    // 7 km along, 200 m off the road, to 2 km short of the end: far beyond the 5 km search radius of the start.
    const from = northOf(eastOf(road.start, 7), 0.2);
    const to = northOf(road.corner, 8);

    const res = await find(rider, from, to);
    expectStatus(res, 200);
    const item = itemFor(res.body, commute);
    expect(item).toMatchObject({
      routeLine: encodeLine([road.start, road.corner, road.end]),
      ride: {
        pickup: { walkMeters: expect.closeTo(200, -1) },
        dropoff: { walkMeters: expect.closeTo(0, -1) },
        // 11 of the 20 km.
        distanceMeters: expect.closeTo(0.55 * (commute.distanceMeters as number), -2),
      },
    });
    expect(itemFor(res.body, straight)).toBeUndefined();

    // The same two places the other way round.
    expect(itemFor((await find(rider, to, from)).body, commute)).toBeUndefined();
    // A place by the straight line, which the road never passes.
    const offRoad = northOf(eastOf(road.start, 5), 5);
    expect(itemFor((await find(rider, offRoad, road.end)).body, commute)).toBeUndefined();
    // Without a destination the rider is too far from the start, as before.
    const near = await api
      .get("/trips/available")
      .set(auth(rider.token))
      .query({ ...from, date: tomorrow() });
    expect(itemFor(near.body, commute)).toBeUndefined();
  });

  it("lists the earliest pickup first and counts pages over the matching runs only", async () => {
    const road = bentRoad();
    const { driver, commute: late } = await bookableCommute({
      ...road.fields,
      departureTime: "09:00",
    });
    const early = await addCommute(driver, { ...road.fields, departureTime: "06:00" });
    const rider = await bookingRider();
    const search = { limit: 1 };

    const first = await find(rider, road.start, road.end, search);
    const second = await find(rider, road.start, road.end, { ...search, page: 2 });
    expect(first.body.data.items[0].commuteId).toBe(early.id);
    expect(second.body.data.items[0].commuteId).toBe(late.id);
    // Tomorrow to the end of the booking window, for both commutes.
    const days = await settingModel.getValue("trips.bookingWindowDays");
    expect(first.body.data.pagination).toMatchObject({
      totalItems: days * 2,
      totalPages: days * 2,
    });
  });

  it("needs both halves of the destination, and gives no ride without one", async () => {
    const road = bentRoad();
    const { commute } = await bookableCommute(road.fields);
    const rider = await bookingRider();
    const get = (query: object) =>
      api
        .get("/trips/available")
        .set(auth(rider.token))
        .query({ ...road.start, ...query });

    expectError(await get({ toLat: 7 }), 400, "toLat: Send toLat and toLng together");
    const res = await get({ date: tomorrow() });
    expect(itemFor(res.body, commute)).toMatchObject({ ride: null, routeLine: expect.any(String) });
  });
});

describe("POST /trips/quote and booking", () => {
  it("shows the same price in the list, the quote and the booking, and books the spots on the road", async () => {
    const road = bentRoad();
    const { commute } = await bookableCommute({ ...road.fields, autoAccept: true });
    const rider = await bookingRider();
    const from = northOf(eastOf(road.start, 4), 0.3);
    const to = eastOf(northOf(road.corner, 5), -0.15);

    const listed = itemFor((await find(rider, from, to)).body, commute);
    const quoted = await quote(rider, commute, from, to);
    expectStatus(quoted, 200);
    expect(quoted.body.data).toEqual(listed!.ride);

    const booked = await requestTrip(rider, commute, { pickup: at(from), dropoff: at(to) });
    expectStatus(booked, 201);
    const trip = booked.body.data;
    expect(trip).toMatchObject({
      totalAmount: listed!.ride.totalAmount,
      heldAmount: listed!.ride.totalAmount,
      distanceMeters: quoted.body.data.distanceMeters,
      scheduledPickupAt: quoted.body.data.scheduledPickupAt,
      pickup: { address: "Roadside stop, Tamale", lat: quoted.body.data.pickup.lat },
      dropoff: { lng: quoted.body.data.dropoff.lng },
      commute: { routeLine: encodeLine([road.start, road.corner, road.end]) },
    });
    expect(trip.pickup.lat).toBeCloseTo(road.start.lat, 4);
    await expectHoldsMatchTrips(rider.userId);

    // Once it's over, the road isn't shown any more.
    expectStatus(await api.post(`/trips/${trip.id}/cancel`).set(auth(rider.token)).send({}), 200);
    const over = await api.get(`/trips/${trip.id}`).set(auth(rider.token));
    expect(over.body.data.commute.routeLine).toBeNull();
  });

  it("charges two halves of the road the distance of the whole", async () => {
    const road = bentRoad();
    const { commute } = await bookableCommute(road.fields);
    const rider = await bookingRider();
    const ride = async (from: Point, to: Point) =>
      (await quote(rider, commute, from, to)).body.data as {
        distanceMeters: number;
        fareBreakdown: { distance: number };
      };
    const [whole, first, second] = await Promise.all([
      ride(road.start, road.end),
      ride(road.start, road.corner),
      ride(road.corner, road.end),
    ]);
    expect(whole.distanceMeters).toBe(commute.distanceMeters);
    expect(
      Math.abs(first.distanceMeters + second.distanceMeters - whole.distanceMeters),
    ).toBeLessThan(3);
    expect(first.fareBreakdown.distance + second.fareBreakdown.distance).toBeCloseTo(
      whole.fareBreakdown.distance,
      1,
    );
  });

  it("takes the later pass when the road comes back past the pickup", async () => {
    // Out 6 km, 300 m over, and back past the start's side: the drop-off is only on the way back.
    const start = remoteSpot();
    const out = eastOf(start, 6);
    const over = northOf(out, 3);
    const end = eastOf(over, -8);
    roads.set(roadKey(start), [start, out, over, end]);
    const { commute } = await bookableCommute({
      startLat: start.lat,
      startLng: start.lng,
      endLat: end.lat,
      endLng: end.lng,
    });
    const rider = await bookingRider();

    const back = await quote(rider, commute, eastOf(over, -2), eastOf(over, -7));
    expectStatus(back, 200);
    expect(back.body.data.distanceMeters).toBeCloseTo(
      (5 / 17) * (commute.distanceMeters as number),
      -2,
    );
    expectError(
      await quote(rider, commute, eastOf(over, -7), eastOf(over, -2)),
      400,
      "Drop-off must come after pickup in the commute's direction of travel",
    );
  });

  it("gets the rider on the last time a road that doubles back passes them, not for the whole loop", async () => {
    // North 6 km and straight back down past the start, then 5 km on.
    const start = remoteSpot();
    const top = northOf(start, 6);
    const end = northOf(start, -5);
    roads.set(roadKey(start), [start, top, end]);
    const { commute } = await bookableCommute({
      startLat: start.lat,
      startLng: start.lng,
      endLat: end.lat,
      endLng: end.lng,
    });
    const rider = await bookingRider();
    const res = await quote(rider, commute, northOf(start, 2), end);
    expectStatus(res, 200);
    expect(res.body.data.distanceMeters).toBeCloseTo(
      (7 / 17) * (commute.distanceMeters as number),
      -2,
    );
  });

  it("refuses places off the road, saying how far, and callers who aren't riders", async () => {
    const road = bentRoad();
    const { driver, commute } = await bookableCommute(road.fields);
    const rider = await bookingRider();
    const toleranceKm = await settingModel.getValue("trips.routeToleranceKm");

    const res = await quote(rider, commute, road.start, northOf(eastOf(road.start, 5), 5));
    expectStatus(res, 400);
    expect(res.body.error).toMatch(/^Drop-off is (4\.9\d|5|5\.0\d?) km from this driver's route/);
    expect(res.body.error).toContain(`within ${toleranceKm} km of it`);

    expectError(
      await quote(driver, commute, road.start, road.end),
      403,
      "Only riders can ask for a price",
    );
    expectStatus(await api.post("/trips/quote").send({}), 401);
  });
});

describe("refreshCommuteRoutes", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const row = (id: string) => db("driverCommutes").where({ id }).first();

  it("fetches missing and old roads, and drops ones kept too long", async () => {
    const [missing, old, paused, fresh] = [bentRoad(), bentRoad(), bentRoad(), bentRoad()];
    const { driver, commute: missingRoad } = await bookableCommute(missing.fields);
    const oldRoad = await addCommute(driver, old.fields);
    const pausedRoad = await addCommute(driver, paused.fields);
    const freshRoad = await addCommute(driver, fresh.fields);
    const set = (commute: TestCommute, fields: object) =>
      db("driverCommutes").where({ id: commute.id }).update(fields);
    await set(missingRoad, { routeLine: null, routeSavedAt: null, routeSouth: null });
    await set(oldRoad, { routeLine: "old", routeSavedAt: daysAgo(26) });
    await set(pausedRoad, { isActive: false, routeSavedAt: daysAgo(30) });
    const freshBefore = await row(freshRoad.id);

    await refreshCommuteRoutes({ userId: driver.userId });

    const [filled, renewed, dropped, untouched] = await Promise.all(
      [missingRoad, oldRoad, pausedRoad, freshRoad].map((commute) => row(commute.id)),
    );
    expect(filled.routeLine).toBe(encodeLine([missing.start, missing.corner, missing.end]));
    expect(filled.routeSouth).not.toBeNull();
    expect(renewed.routeLine).toBe(encodeLine([old.start, old.corner, old.end]));
    expect(renewed.routeSavedAt.getTime()).toBeGreaterThan(daysAgo(1).getTime());
    expect(dropped.routeLine).toBeNull();
    expect(untouched).toEqual(freshBefore);
  });

  it("asks again after some hours, not every hour, when Google has no road", async () => {
    const start = remoteSpot();
    const { driver, commute } = await bookableCommute({
      startLat: start.lat,
      startLng: start.lng,
    });
    const asked = () =>
      vi.mocked(getGoogleRoute).mock.calls.filter(([from]) => from.lat === start.lat).length;
    const before = asked();

    await refreshCommuteRoutes({ userId: driver.userId });
    expect(asked()).toBe(before + 1);
    await refreshCommuteRoutes({ userId: driver.userId });
    expect(asked()).toBe(before + 1);
    await db("driverCommutes")
      .where({ id: commute.id })
      .update({ routeSavedAt: daysAgo(2) });
    await refreshCommuteRoutes({ userId: driver.userId });
    expect(asked()).toBe(before + 2);
  });
});
