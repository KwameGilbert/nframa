import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import { isRequested, publicTrip, tripModel, type Trip } from "../models/trip.model.js";
import { driverCommuteModel, type DriverCommute } from "../models/driverCommute.model.js";
import { driverProfileModel } from "../models/driverProfile.model.js";
import { riderProfileModel } from "../models/riderProfile.model.js";
import { activityLogModel } from "../models/activityLog.model.js";
import { settingModel } from "../models/setting.model.js";
import { userModel } from "../models/user.model.js";
import { walletModel } from "../models/wallet.model.js";
import { assertPermission } from "../middlewares/authorize.js";
import { findCommuteFor } from "./driverCommute.controller.js";
import { logActivity, type ActivitySource } from "../services/activityLog.service.js";
import { getFareSettings } from "../services/fare.service.js";
import { haversineMeters, type Point } from "../services/geo.js";
import { commuteRoute } from "../services/maps.service.js";
import { matchStops, planRide, rideView } from "../services/ride.service.js";
import { sendTripEmail } from "../services/email.service.js";
import { emitToUser } from "../services/socket.service.js";
import { notifyTrip } from "../services/notificationEvents.service.js";
import { AppError } from "../utils/AppError.js";
import { roundMoney } from "../utils/money.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import { addDays, departureAt, isoWeekday, timeOfDay, today } from "../utils/tripTime.js";
import type {
  AvailableTripsQuery,
  AdminListTripsQuery,
  BoardTripInput,
  CancelTripInput,
  CommuteTripsQuery,
  CreateTripInput,
  DeclineTripInput,
  ListTripsQuery,
  QuoteTripInput,
  TripLocationInput,
} from "../schemas/trip.schema.js";

const TRIP_ACTIVITY = { module: "trips", targetType: "trip" } as const;

type TripDetail = NonNullable<Awaited<ReturnType<typeof tripModel.findDetail>>>;

function riderOnly(req: Request, action: string): string {
  if (req.auth?.role !== "rider") {
    throw AppError.forbidden(`Only riders can ${action}`);
  }
  return req.auth.id;
}

// Riders book from today up to trips.bookingWindowDays ahead (service time).
function assertBookableDate(date: string, windowDays: number, now: Date) {
  if (date < today(now)) {
    throw AppError.badRequest("The date can't be in the past");
  }
  if (date > addDays(today(now), windowDays)) {
    throw AppError.badRequest(`Trips can be booked at most ${windowDays} days ahead`);
  }
}

function paginated<T>(
  items: T[],
  totalItems: number,
  { page, limit }: { page: number; limit: number },
) {
  return {
    items,
    pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
  };
}

// The road is only for getting to a trip that is still to come: the commute may have moved since.
const isOver = (trip: Trip) => !constants.trips.ACTIVE_STATUSES.includes(trip.status);

type RunRider = TripDetail["riders"][number];

// Each rider's pickup and drop-off, in route order (stored progress along the commute).
function stopsOf(riders: RunRider[]) {
  return riders
    .flatMap((rider) =>
      (["pickup", "dropoff"] as const).map((type) => ({ type, rider, point: rider[type] })),
    )
    .sort((a, b) => a.point.progress - b.point.progress);
}

// What viewerId may see of a trip: the boarding code is the rider's alone, and the phones (the driver's to the
// rider, the rider's to the driver) and the plate only show once the seat is confirmed. Until then the rider sees
// only their own stops, not who else rides or where they're picked up, so a request can't be used to look at other
// riders. viewerId null is the audit-trail copy, with neither code nor phone.
function tripView(detail: TripDetail, viewerId: string | null) {
  const { trip, commute, driver, rider, vehicle, seatsLeft } = detail;
  const isRider = viewerId === trip.riderUserId;
  const isDriver = viewerId === trip.driverUserId;
  const confirmed = constants.trips.SEAT_STATUSES.includes(trip.status);
  const riders = isRider && !confirmed ? [ownRun(trip)] : detail.riders;

  return {
    ...publicTrip(trip),
    boardingCode: isRider ? trip.boardingCode : null,
    commute: { ...commute, routeLine: isOver(trip) ? null : commute.routeLine },
    driver: {
      fullName: driver.fullName,
      profilePicture: driver.profilePicture,
      phone: isRider && confirmed ? driver.phone : null,
    },
    rider: { ...rider, phone: isDriver && confirmed ? rider.phone : null },
    vehicle: vehicle && { ...vehicle, plate: confirmed ? vehicle.plate : null },
    seatsLeft,
    otherCommuters: riders
      .filter((other) => other.tripId !== trip.id)
      .map(({ firstName, profilePicture }) => ({ firstName, profilePicture })),
    stops: stopsOf(riders).map(({ type, rider: stopRider, point }) => ({
      type,
      address: point.address,
      lat: point.lat,
      lng: point.lng,
      scheduledAt: point.scheduledAt,
      isYou: stopRider.tripId === trip.id,
    })),
  };
}

// The trip's own pickup and drop-off, shaped like one of findDetail's riders.
function ownRun(trip: TripDetail["trip"]): RunRider {
  return {
    tripId: trip.id,
    firstName: null,
    profilePicture: null,
    pickup: {
      address: trip.pickupAddress,
      lat: trip.pickupLat,
      lng: trip.pickupLng,
      progress: trip.pickupProgress,
      scheduledAt: trip.scheduledPickupAt,
    },
    dropoff: {
      address: trip.dropoffAddress,
      lat: trip.dropoffLat,
      lng: trip.dropoffLng,
      progress: trip.dropoffProgress,
      scheduledAt: trip.scheduledDropoffAt,
    },
  };
}

// To its driver, a trip that was never paid for doesn't exist.
function hideUnpaid(req: Request, { trip }: TripDetail) {
  if (req.auth?.id === trip.driverUserId && !isRequested(trip)) {
    throw AppError.notFound(`Trip not found: ${trip.id}`);
  }
}

// Loads a trip for its rider, its driver, or an admin with trips: read. Stale pending requests expire first, so
// the status shown is current.
async function findTripFor(req: Request, id: string): Promise<TripDetail> {
  await tripModel.settleStale({ id });
  const detail = await tripModel.findDetail(id);
  if (!detail) {
    throw AppError.notFound(`Trip not found: ${id}`);
  }
  hideUnpaid(req, detail);
  const { riderUserId, driverUserId } = detail.trip;
  if (req.auth?.id !== riderUserId && req.auth?.id !== driverUserId) {
    await assertPermission(req, "trips", "read");
  }
  return detail;
}

// Loads a trip for its driver to act on, once stale trips are settled (an overdue request expired, ...), so the
// status seen here, and re-checked under the lock in the model, is current.
async function findTripForDriver(req: Request, id: string, action: string): Promise<TripDetail> {
  await tripModel.settleStale({ id });
  const detail = await tripModel.findDetail(id);
  if (!detail) {
    throw AppError.notFound(`Trip not found: ${id}`);
  }
  if (req.auth?.role !== "driver" || req.auth.id !== detail.trip.driverUserId) {
    throw AppError.forbidden(`Only the trip's driver can ${action} it`);
  }
  hideUnpaid(req, detail);
  return detail;
}

const BOARDING_SETTINGS = [
  "trips.boardingRadiusMeters",
  "trips.locationMaxAgeSeconds",
  "trips.boardingEarlyMinutes",
  "trips.boardingLateMinutes",
  "fares.waitGraceMinutes",
  "fares.waitPerMinuteRate",
] as const;

type BoardingSettings = Awaited<ReturnType<typeof boardingSettings>>;

const boardingSettings = () => settingModel.getValues(BOARDING_SETTINGS);

// The driver can mark arrival and scan the rider from trips.boardingEarlyMinutes before the scheduled pickup to
// trips.boardingLateMinutes after it. Deliberately not tied to tripDate: a pickup can fall after midnight.
function assertBoardingWindow(trip: Trip, s: BoardingSettings, now: Date) {
  const pickup = trip.scheduledPickupAt.getTime();
  const opens = new Date(pickup - s["trips.boardingEarlyMinutes"] * constants.time.MINUTE_MS);
  const closes = new Date(pickup + s["trips.boardingLateMinutes"] * constants.time.MINUTE_MS);
  if (now < opens) throw AppError.conflict(`Boarding opens at ${opens.toISOString()}`);
  if (now > closes) throw AppError.conflict(`Boarding closed at ${closes.toISOString()}`);
}

function assertNearPickup(trip: Trip, driverAt: Point, s: BoardingSettings) {
  const pickup = { lat: trip.pickupLat, lng: trip.pickupLng };
  if (haversineMeters(driverAt, pickup) > s["trips.boardingRadiusMeters"]) {
    throw AppError.conflict("You're too far from the pickup point");
  }
}

// Proof the rider is in the car: their app's last location is fresh and within the radius of the driver.
function assertRiderWithDriver(trip: Trip, driverAt: Point, s: BoardingSettings, now: Date) {
  const { riderLat, riderLng, riderLocationAt } = trip;
  const maxAgeMs = s["trips.locationMaxAgeSeconds"] * 1000;
  if (
    riderLat === null ||
    riderLng === null ||
    !riderLocationAt ||
    now.getTime() - riderLocationAt.getTime() > maxAgeMs
  ) {
    throw AppError.conflict("The rider's location is out of date: ask them to open the app");
  }
  const riderAt = { lat: riderLat, lng: riderLng };
  if (haversineMeters(riderAt, driverAt) > s["trips.boardingRadiusMeters"]) {
    throw AppError.conflict("The rider isn't close enough to the vehicle");
  }
}

const tripEvent = ({ trip }: TripDetail) => ({
  tripId: trip.id,
  commuteId: trip.commuteId,
  tripDate: trip.tripDate,
  status: trip.status,
});

// A commute with its distance and time. Commutes created before routes were saved have none: it's worked out once
// and kept.
async function withRoute(commute: DriverCommute) {
  const { distanceMeters, durationSeconds } = commute;
  if (distanceMeters !== null && durationSeconds !== null) {
    return { ...commute, distanceMeters, durationSeconds };
  }
  const route = await commuteRoute(commute);
  await driverCommuteModel.saveRoute(commute, route);
  return { ...commute, ...route };
}

export async function listAvailableTrips(req: Request, res: Response) {
  const riderId = riderOnly(req, "browse trips");
  const { toLat, toLng, ...query } = req.validated.query as AvailableTripsQuery;
  const now = new Date();

  const settings = await settingModel.getValues([
    "trips.bookingWindowDays",
    "trips.availabilityRadiusKm",
    "trips.routeToleranceKm",
  ]);
  assertBookableDate(query.date, settings["trips.bookingWindowDays"], now);

  // From the date given (today by default) to the end of the booking window.
  const search = {
    ...query,
    until: addDays(today(now), settings["trips.bookingWindowDays"]),
    excludeUserId: riderId,
    today: today(now),
    departsAfter: timeOfDay(now),
  };
  const message = "Available trips retrieved successfully";

  if (toLat === undefined || toLng === undefined) {
    const { items, totalItems } = await tripModel.listAvailable({
      ...search,
      radiusMeters: settings["trips.availabilityRadiusKm"] * 1000,
    });
    const withoutRide = items.map((item) => ({ ...item, ride: null }));
    sendSuccess(res, message, paginated(withoutRide, totalItems, query));
    return;
  }

  const rides = await ridesBetween(
    search,
    { lat: query.lat, lng: query.lng },
    { lat: toLat, lng: toLng },
    settings["trips.routeToleranceKm"],
  );
  const from = (query.page - 1) * query.limit;
  sendSuccess(res, message, paginated(rides.slice(from, from + query.limit), rides.length, query));
}

// The runs whose road passes both places in the right order, each with the rider's part of it: earliest date first,
// then earliest pickup, then least walking.
async function ridesBetween(
  search: Parameters<typeof tripModel.listCovering>[0],
  pickup: Point,
  dropoff: Point,
  toleranceKm: number,
) {
  const [runs, fareSettings] = await Promise.all([
    tripModel.listCovering(search, [pickup, dropoff], toleranceKm * 1000),
    getFareSettings(),
  ]);
  // A commute has a run on each date it's offered, all on the same road: match it once.
  const matches = new Map<string, ReturnType<typeof matchStops>>();
  const rides = runs.flatMap(({ departureTime, ...run }) => {
    // Its route is worked out at its next booking, or by the hourly refresh.
    const { distanceMeters, durationSeconds } = run;
    if (distanceMeters === null || durationSeconds === null) return [];
    const commute = { ...run, departureTime, distanceMeters, durationSeconds };
    const stops = matches.get(run.commuteId) ?? matchStops(commute, pickup, dropoff, toleranceKm);
    matches.set(run.commuteId, stops);
    if ("refusal" in stops) return [];
    return [{ ...run, ride: rideView(planRide(commute, run.tripDate, stops, fareSettings)) }];
  });

  const walk = ({ ride }: (typeof rides)[number]) =>
    ride.pickup.walkMeters + ride.dropoff.walkMeters;
  return rides.sort(
    (a, b) =>
      a.tripDate.localeCompare(b.tripDate) ||
      a.ride.scheduledPickupAt.getTime() - b.ride.scheduledPickupAt.getTime() ||
      walk(a) - walk(b) ||
      a.commuteId.localeCompare(b.commuteId),
  );
}

const PLAN_SETTINGS = ["trips.bookingWindowDays", "trips.routeToleranceKm"] as const;

// Everything about a ride that doesn't depend on the rider's wallet or other trips: that the commute takes bookings
// and runs that day, that its road passes both places, and what the ride costs.
async function planTrip(riderId: string, input: QuoteTripInput, now: Date) {
  const commute = await driverCommuteModel.findById(input.commuteId);
  if (!commute) {
    throw AppError.notFound(`Commute not found: ${input.commuteId}`);
  }
  const [driverProfile, driver] = await Promise.all([
    driverProfileModel.findById(commute.userId),
    userModel.findById(commute.userId),
  ]);
  // An offline driver isn't taking bookings: their commutes are hidden from search, and refused here too.
  const driverCanDrive =
    driverProfile?.verificationStatus === "approved" &&
    driverProfile.isOnline &&
    driver?.status === "active" &&
    !driver.deletedAt;
  if (!commute.isActive || !driverProfile || !driverCanDrive) {
    throw AppError.conflict("This commute is not taking bookings");
  }
  if (commute.userId === riderId) {
    throw AppError.badRequest("You can't book your own commute");
  }

  const [settings, fareSettings] = await Promise.all([
    settingModel.getValues(PLAN_SETTINGS),
    getFareSettings(),
  ]);
  if (!commute.recurrenceDays.includes(isoWeekday(input.tripDate))) {
    throw AppError.badRequest(`This commute doesn't run on ${input.tripDate}`);
  }
  assertBookableDate(input.tripDate, settings["trips.bookingWindowDays"], now);

  const routed = await withRoute(commute);
  const stops = matchStops(routed, input.pickup, input.dropoff, settings["trips.routeToleranceKm"]);
  if ("refusal" in stops) {
    throw AppError.badRequest(stops.refusal);
  }
  const plan = planRide(routed, input.tripDate, stops, fareSettings);
  if (plan.scheduledPickupAt <= now) {
    throw AppError.badRequest("This trip's pickup time has already passed");
  }
  // Only possible with every fare and fee setting at zero; a hold must be for a positive amount.
  if (!(plan.fareBreakdown.total > 0)) {
    throw AppError.serviceUnavailable("Fares are not configured");
  }
  return { commute, driverProfile, plan };
}

export async function quoteTrip(req: Request, res: Response) {
  const riderId = riderOnly(req, "ask for a price");
  const { plan } = await planTrip(riderId, req.validated.body as QuoteTripInput, new Date());

  sendSuccess(res, "Trip priced successfully", rideView(plan));
}

export async function requestTrip(req: Request, res: Response) {
  const riderId = riderOnly(req, "request trips");
  const input = req.validated.body as CreateTripInput;
  const paysDirectly = input.paymentMethod !== "wallet";

  if (!(await riderProfileModel.findById(riderId))) {
    throw AppError.badRequest("Create your rider profile before requesting trips");
  }

  const now = new Date();
  const [{ commute, driverProfile, plan }, settings] = await Promise.all([
    planTrip(riderId, input, now),
    settingModel.getValues(["trips.requestExpiryMinutes", "trips.paymentExpiryMinutes"]),
  ]);
  const { pickup, dropoff, scheduledPickupAt, scheduledDropoffAt, fareBreakdown } = plan;

  // Settled first: a stale trip's hold, once released, counts toward the balance.
  await tripModel.settleStale({ riderUserId: riderId });
  const wallet = await walletModel.getWallet(riderId);
  if (paysDirectly) {
    // Paying for it would only strand the money: a frozen wallet can't hold a trip's total.
    if (wallet.status === "frozen") throw AppError.locked("This wallet is frozen");
  } else if (wallet.availableBalance < fareBreakdown.total) {
    throw AppError.conflict("Insufficient wallet balance");
  }
  const overlapping = await tripModel.hasOverlappingTrip(riderId, {
    commuteId: commute.id,
    from: scheduledPickupAt,
    to: scheduledDropoffAt,
  });
  if (overlapping) {
    throw AppError.conflict("You already have a trip at that time");
  }

  // Refused up front even for a pending request, which takes no seat: it could never be accepted. An auto-accept
  // re-counts under the commute lock.
  if ((await tripModel.seatsLeft(commute.id, input.tripDate)) === 0) {
    throw AppError.conflict("This commute is full");
  }

  // Until it's paid the clock is the rider's; the driver's starts once the payment comes in (confirmPaid).
  const minutes =
    settings[paysDirectly ? "trips.paymentExpiryMinutes" : "trips.requestExpiryMinutes"];
  const expiresAt = new Date(
    Math.min(now.getTime() + minutes * constants.time.MINUTE_MS, scheduledPickupAt.getTime()),
  );
  const created = await tripModel.createTrip(
    {
      commuteId: commute.id,
      riderUserId: riderId,
      driverUserId: commute.userId,
      tripDate: input.tripDate,
      pickupAddress: input.pickup.address,
      pickupLat: pickup.lat,
      pickupLng: pickup.lng,
      dropoffAddress: input.dropoff.address,
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
      pickupProgress: pickup.progress,
      dropoffProgress: dropoff.progress,
      distanceMeters: plan.distanceMeters,
      durationSeconds: plan.durationSeconds,
      scheduledPickupAt,
      scheduledDropoffAt,
      expiresAt,
      fare: fareBreakdown.fare,
      platformFee: fareBreakdown.platformFee,
      bookingFee: fareBreakdown.bookingFee,
      totalAmount: fareBreakdown.total,
      driverEarnings: fareBreakdown.driverEarnings,
      fareBreakdown,
      paymentMethod: input.paymentMethod,
    },
    { autoAccept: driverProfile.autoAcceptBookings },
  );
  const detail = (await tripModel.findDetail(created.id)) as TripDetail;
  const accepted = created.status === "accepted";

  sendCreated(
    res,
    paysDirectly
      ? "Trip created, waiting for payment"
      : accepted
        ? "Trip booked successfully"
        : "Trip requested successfully",
    tripView(detail, riderId),
  );

  if (!paysDirectly) announceRequest(detail);
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.request",
    description: paysDirectly
      ? "Created a trip to pay for"
      : accepted
        ? "Booked a trip (accepted automatically)"
        : "Requested a trip",
    targetId: created.id,
    after: tripView(detail, null),
  });
}

// Tells the driver about a new request (or booking, when they auto-accept).
function announceRequest(detail: TripDetail) {
  emitToUser(detail.trip.driverUserId, "trip:requested", tripEvent(detail));
  void sendTripEmail(detail.trip.driverUserId, "requested", detail.trip);
}

// Called once a direct payment is settled, by the rider's app checking it, the gateway's webhook or a background job (no signed-in
// user, but it's the rider's money); and when unpaid trips are cancelled under a rider. The driver first hears of a
// trip here, and never of a cancelled one.
export async function announcePaidTrips(
  source: ActivitySource,
  { confirmed, cancelled }: { confirmed: Trip[]; cancelled: Trip[] },
) {
  for (const { id } of [...confirmed, ...cancelled]) {
    const detail = await tripModel.findDetail(id);
    if (!detail) continue;
    const { trip } = detail;
    const wentAhead = confirmed.some((paid) => paid.id === id);
    if (wentAhead) {
      emitToUser(trip.riderUserId, "trip:paid", tripEvent(detail));
      announceRequest(detail);
    } else {
      emitToUser(trip.riderUserId, "trip:cancelled", {
        ...tripEvent(detail),
        cancelledBy: "system",
        reason: trip.cancellationReason,
      });
      void notifyTrip(trip.riderUserId, "cancelled", trip);
      void sendTripEmail(trip.riderUserId, "cancelled", trip, "system");
    }
    logActivity(source, {
      ...TRIP_ACTIVITY,
      actorId: ("auth" in source && source.auth?.id) || trip.riderUserId,
      action: wentAhead ? "trip.paid" : "trip.cancel",
      description: wentAhead
        ? "Paid for a trip"
        : "Cancelled a trip that could no longer go ahead (as the system)",
      targetId: id,
      redact: ["data", "Data"],
      after: tripView(detail, null),
    });
  }
}

export async function listTrips(req: Request, res: Response) {
  const role = req.auth?.role;
  if (!req.auth || (role !== "rider" && role !== "driver")) {
    throw AppError.forbidden("Only riders and drivers have trips");
  }
  const userId = req.auth.id;
  const query = req.validated.query as ListTripsQuery;

  await tripModel.settleStale(
    role === "rider" ? { riderUserId: userId } : { driverUserId: userId },
  );
  const { items, totalItems } = await tripModel.listForUser({ ...query, userId, as: role });

  sendSuccess(res, "Trips retrieved successfully", paginated(items, totalItems, query));
}

export async function getTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const detail = await findTripFor(req, id);

  sendSuccess(res, "Trip retrieved successfully", tripView(detail, req.auth?.id ?? null));
}

export async function cancelTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const { reason } = req.validated.body as CancelTripInput;

  await tripModel.settleStale({ id });
  const before = await tripModel.findDetail(id);
  if (!before) {
    throw AppError.notFound(`Trip not found: ${id}`);
  }
  const { riderUserId, driverUserId } = before.trip;
  const callerId = req.auth?.id;
  const by = callerId === riderUserId ? "rider" : callerId === driverUserId ? "driver" : null;
  if (!by) {
    throw AppError.forbidden("Only the trip's rider or driver can cancel it");
  }
  hideUnpaid(req, before);

  await tripModel.cancelTrip(id, { by, reason });
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "Trip cancelled successfully", tripView(after, callerId ?? null));

  // The driver never heard of an unpaid trip, so there's nothing to tell them.
  if (isRequested(after.trip)) {
    const other = by === "rider" ? driverUserId : riderUserId;
    void notifyTrip(other, "cancelled", after.trip, by);
    emitToUser(other, "trip:cancelled", {
      ...tripEvent(after),
      cancelledBy: by,
      reason: after.trip.cancellationReason,
    });
    void sendTripEmail(other, "cancelled", after.trip, by);
  }
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.cancel",
    description: `Cancelled a trip (as the ${by})`,
    targetId: id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

export async function acceptTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const before = await findTripForDriver(req, id, "accept");
  await tripModel.acceptWithHold(id);
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "Trip accepted successfully", tripView(after, before.trip.driverUserId));

  emitToUser(after.trip.riderUserId, "trip:accepted", tripEvent(after));
  void sendTripEmail(after.trip.riderUserId, "accepted", after.trip);
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.accept",
    description: "Accepted a trip request",
    targetId: id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

export async function declineTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const { reason } = req.validated.body as DeclineTripInput;

  const before = await findTripForDriver(req, id, "decline");
  await tripModel.declineTrip(id, reason);
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "Trip declined successfully", tripView(after, before.trip.driverUserId));

  announceDecline(req, before, after, "Declined a trip request");
}

// Tells the rider (socket event, plus the in-app notice and email) and records the decline.
function announceDecline(req: Request, before: TripDetail, after: TripDetail, description: string) {
  emitToUser(after.trip.riderUserId, "trip:declined", {
    ...tripEvent(after),
    reason: after.trip.cancellationReason,
  });
  void sendTripEmail(after.trip.riderUserId, "declined", after.trip);
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.decline",
    description,
    targetId: after.trip.id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

export const DRIVER_OFFLINE_REASON = "The driver isn't taking bookings right now";

// Called when a driver goes offline: their pending requests are declined, so riders aren't left waiting on
// someone who won't answer. Accepted trips stay booked: the driver still has to do them (or cancel them one
// by one, which releases the rider's money). A request settled first by someone else is skipped. Best effort,
// like the overlap check: a request that passed its check just before the switch can still land pending, but
// it can't be accepted (lockBookableCommute) and expires.
export async function declinePendingRequests(req: Request, driverUserId: string): Promise<number> {
  let declined = 0;
  for (const id of await tripModel.pendingIdsForDriver(driverUserId)) {
    const before = await tripModel.findDetail(id);
    if (!before) continue;
    try {
      await tripModel.declineTrip(id, DRIVER_OFFLINE_REASON);
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 409) continue;
      throw err;
    }
    const after = (await tripModel.findDetail(id)) as TripDetail;
    announceDecline(req, before, after, "Declined a trip request: the driver went offline");
    declined++;
  }
  return declined;
}

// The driver's manifest for one date's run: every trip on it, plus the seats and the route sheet of confirmed
// stops (with first names, since the driver has to find each rider).
export async function listCommuteTrips(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const { date = today(), ...query } = req.validated.query as CommuteTripsQuery;

  const commute = await findCommuteFor(req, id, "read");
  await tripModel.settleStale({ commuteId: id });
  const [{ items, totalItems }, riders, seatsLeft] = await Promise.all([
    tripModel.listManifest({
      ...query,
      commuteId: id,
      tripDate: date,
      showPhones: req.auth?.id === commute.userId,
    }),
    tripModel.ridersOnRun(id, date),
    tripModel.seatsLeft(id, date),
  ]);

  sendSuccess(res, "Commute trips retrieved successfully", {
    commuteId: id,
    date,
    departureAt: departureAt(date, commute.departureTime),
    capacity: commute.capacity,
    seatsLeft,
    stops: stopsOf(riders).map(({ type, rider, point }) => ({
      type,
      tripId: rider.tripId,
      firstName: rider.firstName,
      address: point.address,
      lat: point.lat,
      lng: point.lng,
      scheduledAt: point.scheduledAt,
    })),
    ...paginated(items, totalItems, query),
  });
}

// The rider's app reports where they are while waiting for the pickup, for the boarding scan to check.
export async function shareTripLocation(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const point = req.validated.body as TripLocationInput;

  const trip = await tripModel.findById(id);
  if (!trip) {
    throw AppError.notFound(`Trip not found: ${id}`);
  }
  if (req.auth?.id !== trip.riderUserId) {
    throw AppError.forbidden("Only the trip's rider can share their location for it");
  }
  if (trip.status !== "accepted") {
    throw AppError.conflict(`Can't share your location for a trip that is ${trip.status}`);
  }
  const earlyMinutes = await settingModel.getValue("trips.boardingEarlyMinutes");
  const opens = new Date(
    trip.scheduledPickupAt.getTime() - earlyMinutes * constants.time.MINUTE_MS,
  );
  if (new Date() < opens) {
    throw AppError.conflict(`You can share your location from ${opens.toISOString()}`);
  }
  const location = await tripModel.shareRiderLocation(id, point);

  sendSuccess(res, "Location shared successfully", location);
}

export async function markArrived(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const driverAt = req.validated.body as TripLocationInput;

  const before = await findTripForDriver(req, id, "mark arrival for");
  // A repeat mark changes nothing, so it isn't checked again; any status but accepted is refused in the model.
  if (before.trip.status === "accepted" && !before.trip.arrivedAt) {
    const settings = await boardingSettings();
    assertBoardingWindow(before.trip, settings, new Date());
    assertNearPickup(before.trip, driverAt, settings);
  }
  const { changed } = await tripModel.markArrived(id);
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "Arrival marked successfully", tripView(after, before.trip.driverUserId));
  if (!changed) return;

  void notifyTrip(after.trip.riderUserId, "driverArrived", after.trip);
  emitToUser(after.trip.riderUserId, "trip:driver_arrived", {
    ...tripEvent(after),
    arrivedAt: after.trip.arrivedAt,
  });
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.arrive",
    description: "Arrived at the pickup point",
    targetId: id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

// The driver scans the rider's boarding code. Checks, in order: the code is on one of the caller's trips (anything
// else is the same 404, so codes can't be probed), the trip is accepted and today, inside the boarding window, the
// driver near the pickup, and the rider's shared location fresh and near the driver.
export async function boardTrip(req: Request, res: Response) {
  if (req.auth?.role !== "driver") {
    throw AppError.forbidden("Only drivers can board riders");
  }
  const driverId = req.auth.id;
  const { code, ...driverAt } = req.validated.body as BoardTripInput;

  const found = await tripModel.findByBoardingCode(code, driverId);
  if (!found) {
    throw AppError.notFound("No trip found for that code");
  }
  await tripModel.settleStale({ id: found.id });
  const before = (await tripModel.findDetail(found.id)) as TripDetail;
  const { trip } = before;
  if (trip.status !== "accepted") {
    throw AppError.conflict(`Can't board a trip that is ${trip.status}`);
  }
  const settings = await boardingSettings();
  const now = new Date();
  assertBoardingWindow(trip, settings, now);
  assertNearPickup(trip, driverAt, settings);
  assertRiderWithDriver(trip, driverAt, settings, now);

  await tripModel.boardTrip(trip.id, driverAt, settings);
  const after = (await tripModel.findDetail(trip.id)) as TripDetail;

  sendSuccess(res, "Rider boarded successfully", tripView(after, driverId));

  emitToUser(trip.riderUserId, "trip:boarded", {
    ...tripEvent(after),
    boardedAt: after.trip.boardedAt,
    waitMinutes: after.trip.waitMinutes,
    waitCharge: after.trip.waitCharge,
  });
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.board",
    description: "Boarded a rider",
    targetId: trip.id,
    redact: ["code"],
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

export async function completeTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const before = await findTripForDriver(req, id, "complete");
  await tripModel.completeTrip(id);
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "Trip completed successfully", tripView(after, before.trip.driverUserId));

  void notifyTrip(after.trip.riderUserId, "completed", after.trip);
  void notifyTrip(after.trip.driverUserId, "completed", after.trip);
  emitToUser(after.trip.riderUserId, "trip:completed", {
    ...tripEvent(after),
    completedAt: after.trip.completedAt,
  });
  void sendTripEmail(after.trip.riderUserId, "completedRider", after.trip);
  void sendTripEmail(after.trip.driverUserId, "completedDriver", after.trip);
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.complete",
    description: "Completed a trip",
    targetId: id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

// Only once the boarding window has closed: until then the rider can still be scanned.
export async function reportNoShow(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  const before = await findTripForDriver(req, id, "report a no-show for");
  if (before.trip.status === "accepted") {
    const lateMinutes = await settingModel.getValue("trips.boardingLateMinutes");
    const opens = new Date(
      before.trip.scheduledPickupAt.getTime() + lateMinutes * constants.time.MINUTE_MS,
    );
    if (new Date() < opens) {
      throw AppError.conflict(`You can report a no-show from ${opens.toISOString()}`);
    }
  }
  await tripModel.reportNoShow(id);
  const after = (await tripModel.findDetail(id)) as TripDetail;

  sendSuccess(res, "No-show reported successfully", tripView(after, before.trip.driverUserId));

  emitToUser(after.trip.riderUserId, "trip:no_show", {
    ...tripEvent(after),
    reason: after.trip.cancellationReason,
  });
  void sendTripEmail(after.trip.riderUserId, "noShow", after.trip);
  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.no_show",
    description: "Reported that the rider didn't show up",
    targetId: id,
    before: tripView(before, null),
    after: tripView(after, null),
  });
}

export async function adminListTrips(req: Request, res: Response) {
  const query = req.validated.query as AdminListTripsQuery;
  const { items, totalItems } = await tripModel.listAll(query);

  sendSuccess(res, "Trips retrieved successfully", paginated(items, totalItems, query));

  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.list",
    description: `Viewed ${items.length} trip${items.length === 1 ? "" : "s"} (page ${query.page})`,
  });
}

type AdminOverview = NonNullable<Awaited<ReturnType<typeof tripModel.findAdminOverview>>>;
type HistoryEntry = Awaited<ReturnType<typeof activityLogModel.historyFor>>[number];

// Net money a user's successful ledger rows moved for this trip: debits count against them, credits for them.
function netMoney(ledger: AdminOverview["ledger"], userId: string, direction: "debit" | "credit") {
  const sign = (row: { direction: string }) => (row.direction === direction ? 1 : -1);
  return roundMoney(
    ledger
      .filter((row) => row.userId === userId && row.status === "success")
      .reduce((sum, row) => sum + sign(row) * row.amount, 0),
  );
}

// The admin's full picture of one trip. Unlike tripView it is not narrowed to a viewer: every rider on the run, the
// whole ledger and the change history. Left out on purpose: the boarding code (the rider's to show, the driver's
// to scan) and phone numbers and emails (an admin reaches those through GET /users/:id with users: read).
function adminTripView(overview: AdminOverview, history: HistoryEntry[]) {
  const { detail, commute, people, profile, run, seatsTaken, ledger } = overview;
  const { trip, vehicle } = detail;
  const person = (id: string) => people.find((p) => p.id === id);
  const account = (id: string) => {
    const user = person(id);
    return {
      id,
      fullName: user?.fullName ?? null,
      profilePicture: user?.profilePicture ?? null,
      status: user?.status ?? null,
      memberSince: user?.createdAt ?? null,
      deletedAt: user?.deletedAt ?? null,
    };
  };
  const riderPaid = netMoney(ledger, trip.riderUserId, "debit");
  const driverReceived = netMoney(ledger, trip.driverUserId, "credit");

  return {
    ...publicTrip(trip),
    riderLocation:
      trip.riderLat === null || trip.riderLng === null
        ? null
        : { lat: trip.riderLat, lng: trip.riderLng, recordedAt: trip.riderLocationAt },
    boardingLocation:
      trip.boardingLat === null || trip.boardingLng === null
        ? null
        : { lat: trip.boardingLat, lng: trip.boardingLng },
    commute: {
      id: trip.commuteId,
      startAddress: commute.startAddress,
      startLat: Number(commute.startLat),
      startLng: Number(commute.startLng),
      endAddress: commute.endAddress,
      endLat: Number(commute.endLat),
      endLng: Number(commute.endLng),
      departureAt: detail.commute.departureAt,
      recurrenceDays: commute.recurrenceDays,
      capacity: commute.capacity,
      isActive: commute.isActive,
      distanceMeters: commute.distanceMeters,
      durationSeconds: commute.durationSeconds,
    },
    rider: account(trip.riderUserId),
    driver: {
      ...account(trip.driverUserId),
      verificationStatus: profile?.verificationStatus ?? null,
      isOnline: profile?.isOnline ?? null,
      autoAcceptBookings: profile?.autoAcceptBookings ?? null,
    },
    vehicle,
    run: {
      capacity: commute.capacity,
      seatsTaken,
      seatsLeft: detail.seatsLeft,
      riders: run.map((row) => ({
        tripId: row.id,
        isThisTrip: row.id === trip.id,
        status: row.status,
        rider: {
          id: row.riderUserId,
          fullName: row.riderFullName,
          profilePicture: row.riderProfilePicture,
        },
        pickupAddress: row.pickupAddress,
        dropoffAddress: row.dropoffAddress,
        scheduledPickupAt: row.scheduledPickupAt,
        totalAmount: Number(row.totalAmount),
        requestedAt: row.createdAt,
        acceptedAt: row.acceptedAt,
        boardedAt: row.boardedAt,
        completedAt: row.completedAt,
        cancelledAt: row.cancelledAt,
        cancelledBy: row.cancelledBy,
      })),
    },
    payments: {
      riderPaid,
      driverReceived,
      heldAmount: trip.heldAmount,
      // A no-show the driver reported is charged and paid out like a completed trip.
      platformRetained:
        trip.status === "completed" || (trip.status === "no_show" && riderPaid > 0)
          ? roundMoney(riderPaid - driverReceived)
          : null,
      transactions: ledger.map((row) => ({
        id: row.id,
        party: row.userId === trip.riderUserId ? "rider" : "driver",
        userId: row.userId,
        type: row.type,
        direction: row.direction,
        amount: row.amount,
        currency: row.currency,
        status: row.status,
        balanceAfter: row.balanceAfter,
        createdAt: row.createdAt,
      })),
    },
    history: history.map(({ id, action, description, actor, changedFields, createdAt }) => ({
      id,
      action,
      description,
      actor,
      changedFields,
      createdAt,
    })),
  };
}

export async function adminGetTrip(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };

  await tripModel.settleStale({ id });
  const overview = await tripModel.findAdminOverview(id);
  if (!overview) {
    throw AppError.notFound(`Trip not found: ${id}`);
  }
  const history = await activityLogModel.historyFor("trip", id, 50);

  sendSuccess(res, "Trip retrieved successfully", adminTripView(overview, history));

  logActivity(req, {
    ...TRIP_ACTIVITY,
    action: "trip.view",
    description: "Viewed a trip's full details",
    targetId: id,
  });
}

export async function adminCancelTrip(req: Request, res: Response) {
  try {
    const params = req.validated.params as { id?: string; tripId?: string };
    const id = (params.tripId ?? params.id)!;
    const { reason } = req.validated.body as CancelTripInput;

    await tripModel.settleStale({ id });
    const before = await tripModel.findDetail(id);
    if (!before) {
      throw AppError.notFound(`Trip not found: ${id}`);
    }
    const { riderUserId, driverUserId } = before.trip;

    await tripModel.cancelTrip(id, { by: "admin", reason });
    const after = (await tripModel.findDetail(id)) as TripDetail;

    sendSuccess(res, "Trip cancelled successfully", tripView(after, null));

    for (const userId of isRequested(after.trip) ? [riderUserId, driverUserId] : [riderUserId]) {
      void notifyTrip(userId, "cancelled", after.trip, "admin");
      emitToUser(userId, "trip:cancelled", {
        ...tripEvent(after),
        cancelledBy: "admin",
        reason: after.trip.cancellationReason,
      });
      void sendTripEmail(userId, "cancelled", after.trip, "admin");
    }

    logActivity(req, {
      ...TRIP_ACTIVITY,
      action: "trip.cancel",
      description: `Cancelled a trip (as admin)` + (reason ? `: ${reason}` : ""),
      targetId: id,
      before: tripView(before, null),
      after: tripView(after, null),
    });
  } catch (err) {
    console.error("DEBUG adminCancelTrip error:", err);
    throw err;
  }
}
