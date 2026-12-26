import { constants } from "../config/constants/index.js";
import type { DriverCommute } from "../models/driverCommute.model.js";
import { calculateFare, type FareSettings } from "./fare.service.js";
import { decodeLine, spotsNear, type LineSpot, type Point } from "./geo.js";
import { departureAt } from "../utils/tripTime.js";

// What a ride is planned from: where the commute goes, how long it takes and when it leaves.
export type PlannedCommute = Pick<
  DriverCommute,
  "startLat" | "startLng" | "endLat" | "endLng" | "routeLine" | "departureTime"
> & { distanceMeters: number; durationSeconds: number };

export interface Stops {
  pickup: LineSpot;
  dropoff: LineSpot;
}

// The road a commute follows, or the straight line from its start to its end until the road is known.
function lineOf(commute: Omit<PlannedCommute, "distanceMeters" | "durationSeconds">): Point[] {
  const line = commute.routeLine ? decodeLine(commute.routeLine) : [];
  return line.length > 1
    ? line
    : [
        { lat: commute.startLat, lng: commute.startLng },
        { lat: commute.endLat, lng: commute.endLng },
      ];
}

// Rounded to what the database stores, which requires pickup strictly before drop-off.
const toProgress = (value: number) => Math.round(value * 10_000) / 10_000;
const toDegrees = (value: number) => Number(value.toFixed(6));

// Where on the commute's road a rider gets on and off: the closest spots to the places they asked for, so the driver
// never leaves the road. Answers why not (for the rider to read) when a place is too far from it, or they'd be going
// the wrong way.
export function matchStops(
  commute: Omit<PlannedCommute, "distanceMeters" | "durationSeconds">,
  pickup: Point,
  dropoff: Point,
  toleranceKm: number,
): Stops | { refusal: string } {
  const line = lineOf(commute);
  const near = (point: Point) => spotsNear(point, line, toleranceKm * 1000);
  const pickups = near(pickup);
  const dropoffs = near(dropoff);

  for (const [label, point, spots] of [
    ["Pickup", pickup, pickups],
    ["Drop-off", dropoff, dropoffs],
  ] as const) {
    if (spots.length === 0) {
      const meters = spotsNear(point, line, Infinity)[0]?.metersAway ?? 0;
      // Rounded up, so a place just outside never reads as being inside.
      const km = Math.ceil(meters / 10) / 100;
      return {
        refusal: `${label} is ${km} km from this driver's route. Choose a place within ${toleranceKm} km of it`,
      };
    }
  }

  // Where the road passes a place twice, the pair in the direction of travel with the least walking, unless a little
  // more of it saves a long ride round.
  let best: Stops | null = null;
  let lowest = Infinity;
  for (const on of pickups) {
    for (const off of dropoffs) {
      if (toProgress(on.progress) >= toProgress(off.progress)) continue;
      const cost =
        on.metersAway +
        off.metersAway +
        (off.metersAlong - on.metersAlong) / constants.maps.RIDE_METERS_PER_WALK_METER;
      if (cost < lowest) {
        lowest = cost;
        best = { pickup: on, dropoff: off };
      }
    }
  }
  if (!best) {
    return { refusal: "Drop-off must come after pickup in the commute's direction of travel" };
  }
  const stored = (spot: LineSpot): LineSpot => ({
    lat: toDegrees(spot.lat),
    lng: toDegrees(spot.lng),
    metersAway: Math.round(spot.metersAway),
    metersAlong: Math.round(spot.metersAlong),
    progress: toProgress(spot.progress),
  });
  return { pickup: stored(best.pickup), dropoff: stored(best.dropoff) };
}

// A rider's part of one date's run: when they get on and off, and what it costs. Browsing, quoting and booking all
// price a ride here, so the rider pays what they were shown. The distance and time are their share of the driver's
// road.
export function planRide(
  commute: PlannedCommute,
  tripDate: string,
  { pickup, dropoff }: Stops,
  fareSettings: FareSettings,
) {
  const leaves = departureAt(tripDate, commute.departureTime).getTime();
  const at = (progress: number) =>
    new Date(leaves + Math.round(progress * commute.durationSeconds) * 1000);
  const share = dropoff.progress - pickup.progress;
  const distanceMeters = Math.round(share * commute.distanceMeters);
  const durationSeconds = Math.round(share * commute.durationSeconds);

  return {
    pickup,
    dropoff,
    scheduledPickupAt: at(pickup.progress),
    scheduledDropoffAt: at(dropoff.progress),
    distanceMeters,
    durationSeconds,
    fareBreakdown: calculateFare({ distanceMeters, durationSeconds }, fareSettings),
  };
}

export type RidePlan = ReturnType<typeof planRide>;

// The plan as riders see it.
export function rideView(plan: RidePlan) {
  const stop = ({ lat, lng, metersAway }: LineSpot) => ({ lat, lng, walkMeters: metersAway });
  return {
    pickup: stop(plan.pickup),
    dropoff: stop(plan.dropoff),
    scheduledPickupAt: plan.scheduledPickupAt,
    scheduledDropoffAt: plan.scheduledDropoffAt,
    distanceMeters: plan.distanceMeters,
    durationSeconds: plan.durationSeconds,
    totalAmount: plan.fareBreakdown.total,
    fareBreakdown: plan.fareBreakdown,
  };
}
