import { errorResponse, rateLimitedResponse, registry, successResponse } from "./registry.js";
import { idParamsSchema } from "../schemas/common.schema.js";
import {
  adminListTripsQuerySchema,
  adminTripDetailSchema,
  availableTripListSchema,
  availableTripsQuerySchema,
  boardTripSchema,
  cancelTripSchema,
  commuteManifestSchema,
  commuteTripsQuerySchema,
  createTripSchema,
  declineTripSchema,
  listTripsQuerySchema,
  riderLocationSchema,
  tripDetailSchema,
  tripIdParamsSchema,
  tripListSchema,
  tripLocationSchema,
  quoteTripSchema,
  rideSchema,
} from "../schemas/trip.schema.js";

const unauthorized = errorResponse("Missing or invalid access token");
const TRIP_ID = "7c1e9a52-3b4d-4f6e-8a90-1b2c3d4e5f60";
const tripNotFound = errorResponse("No trip has this id", `Trip not found: ${TRIP_ID}`);
const COMMUTE_ID = "3f2b8c1e-6d4a-4e9b-9a57-1c0d8e2f7b34";
const locationBody = { content: { "application/json": { schema: tripLocationSchema } } };

registry.registerPath({
  method: "get",
  path: "/trips/available",
  tags: ["Rider - Trips"],
  summary: "Find commutes to ride on a date and the days after it (riders)",
  description:
    "Runs of commutes whose start is within the trips.availabilityRadiusKm setting of the rider's location, on every date from the given date (today by default; it can't be in the past or beyond the window) up to trips.bookingWindowDays ahead: active, running that weekday, with an approved and active driver who is online (taking bookings: an offline driver's commutes are left out for every date), not yet departed (for today), and with a seat left on that date. One item per commute and date (tripDate), earliest date first, then nearest start, then earliest departure.\n\nWith toLat and toLng (where the rider is going), lat and lng are where they get on and the radius doesn't apply: every run whose road passes within trips.routeToleranceKm of both places, in that order, is listed, wherever it starts. Each then has a ride: the spots on the road where the rider gets on and off (the driver never leaves the road) and the walk to each, the times, and what it costs. Those are sorted by date, then pickup time, then walking. Without a destination ride is null; ask POST /trips/quote for a price. routeLine is the driver's planned road, to draw on a map.",
  security: [{ bearerAuth: [] }],
  request: { query: availableTripsQuerySchema },
  responses: {
    200: successResponse("Available trips retrieved successfully", availableTripListSchema),
    400: errorResponse(
      "Invalid query, or a date in the past or beyond the booking window",
      "The date can't be in the past",
    ),
    401: unauthorized,
    403: errorResponse("The caller isn't a rider", "Only riders can browse trips"),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/quote",
  tags: ["Rider - Trips"],
  summary: "Price a ride before booking it (riders)",
  description:
    "What the rider's part of a run would be: where on the road they get on and off, how far they walk to each, the times and the price. For the map, when the rider moves a stop. Makes the same checks as POST /trips on the commute, the date and the two places, with the same messages, and gives the same price; it doesn't check the rider's wallet, other trips or free seats, and books nothing.",
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: quoteTripSchema } } } },
  responses: {
    200: successResponse("Trip priced successfully", rideSchema),
    400: errorResponse(
      "Invalid body, own commute, wrong weekday, outside the booking window, off the route, wrong direction, or the pickup time has passed",
      "Drop-off is 2.3 km from this driver's route. Choose a place within 0.5 km of it",
    ),
    401: unauthorized,
    403: errorResponse("The caller isn't a rider", "Only riders can ask for a price"),
    404: errorResponse("No commute has this id", `Commute not found: ${COMMUTE_ID}`),
    409: errorResponse(
      "The commute is paused, or its driver not approved or offline",
      "This commute is not taking bookings",
    ),
    429: rateLimitedResponse,
    503: errorResponse(
      "Every fare and fee setting is zero, so there is nothing to charge",
      "Fares are not configured",
    ),
  },
});

registry.registerPath({
  method: "post",
  path: "/trips",
  tags: ["Rider - Trips"],
  summary: "Request a seat on a commute (riders)",
  description: [
    "Checks, in order: the caller is a rider with a rider profile; the commute exists, is active and its driver approved and online (taking bookings); it isn't the caller's own; it runs on tripDate's weekday and tripDate is within the booking window; pickup and drop-off are each within trips.routeToleranceKm of the road the commute follows (routeLine, or the straight line from start to end until the road is known), with pickup before drop-off in the direction of travel; the scheduled pickup (departure plus the share of the commute's driving time up to the pickup) is still ahead; the rider's available balance covers the total (only when paymentMethod is wallet); and the rider has no other trip overlapping in time.",
    "",
    "The trip's pickup and drop-off are saved as the closest spots on the road to the places sent, keeping the addresses sent: the rider walks to them. The price is for the rider's share of the driver's road (fare plus platform and booking fees; the driver earns the fare), the same as the search and POST /trips/quote give. If the driver accepts bookings automatically, the trip is accepted at once: a seat is taken and the total is held in the rider's wallet (not yet charged). Otherwise it is pending: no seat, no hold, and it expires after trips.requestExpiryMinutes (or at the pickup time, if sooner) unless the driver answers.",
    "",
    "With paymentMethod mobile_money, the trip instead starts awaiting_payment whatever the driver's setting: no seat, no hold, and the driver isn't told. Pay for it (or for several, such as a recurring ride's dates) with POST /trip-payments; once paid, the total is held and it becomes pending, or accepted at once when the driver accepts automatically. Unpaid, it expires after trips.paymentExpiryMinutes.",
    "",
    'The response message says which happened: "Trip booked successfully" (accepted automatically), "Trip requested successfully" (pending) or "Trip created, waiting for payment" (awaiting_payment).',
  ].join("\n"),
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: createTripSchema } } } },
  responses: {
    201: successResponse("Trip requested successfully", tripDetailSchema),
    400: errorResponse(
      "Invalid body, no rider profile, own commute, wrong weekday, outside the booking window, off the route, wrong direction, or the pickup time has passed",
      "Pickup is 2.3 km from this driver's route. Choose a place within 0.5 km of it",
    ),
    401: unauthorized,
    403: errorResponse("The caller isn't a rider", "Only riders can request trips"),
    404: errorResponse("No commute has this id", `Commute not found: ${COMMUTE_ID}`),
    409: errorResponse(
      'The commute is paused, or its driver not approved or offline ("This commute is not taking bookings"); not enough available balance; an overlapping trip; already a trip on this commute that date; or no seat left',
      "Insufficient wallet balance",
    ),
    429: rateLimitedResponse,
    503: errorResponse(
      "Every fare and fee setting is zero, so there is nothing to charge",
      "Fares are not configured",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/trips",
  tags: ["Driver - Trips", "Rider - Trips"],
  summary: "List my trips (riders: their own; drivers: trips on their commutes)",
  description:
    "upcoming: awaiting_payment (riders only: a driver never sees an unpaid trip), pending, accepted or boarded and not over yet (boarded, or the drop-off still ahead), soonest first. past: everything else, newest first. Pending requests past their expiry show as expired, and trips left unfinished trips.staleAfterHours after their scheduled drop-off are settled first (accepted: no_show by the system, hold released; boarded: completed, driver paid).",
  security: [{ bearerAuth: [] }],
  request: { query: listTripsQuerySchema },
  responses: {
    200: successResponse("Trips retrieved successfully", tripListSchema),
    400: errorResponse("Invalid when, status, page or limit"),
    401: unauthorized,
    403: errorResponse("The caller is an admin", "Only riders and drivers have trips"),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/trips/{id}",
  tags: ["Admin - Trips", "Driver - Trips", "Rider - Trips"],
  summary: "Get a trip (its rider, its driver, or an admin with trips: read)",
  description:
    "The trip with its commute, driver, rider, vehicle, seats left on that date, the other riders with a confirmed seat (first name and photo only) and every confirmed rider's pickup and drop-off as stops in route order. Until the rider's own trip is accepted, the rider sees no other riders and only their own two stops. The boarding code is shown to the rider only. Once boarded, it carries waitMinutes (waiting is free for now: waitCharge is always 0). Unfinished trips are settled first, as in GET /trips. Once the trip is accepted, the driver's phone is shown to the rider, the rider's phone to the driver, and the vehicle's plate to both.",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema },
  responses: {
    200: successResponse("Trip retrieved successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id"),
    401: unauthorized,
    403: errorResponse("Not the trip's rider or driver, and lacking trips: read"),
    404: tripNotFound,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/cancel",
  tags: ["Driver - Trips", "Rider - Trips"],
  summary: "Cancel a trip (its rider before boarding, or its driver once accepted)",
  description:
    "The rider can cancel an awaiting_payment, pending or accepted trip; the driver an accepted one. Cancelling an accepted trip frees its seat. Any held money goes back to the rider's available wallet balance (nothing is charged), including what they paid by mobile money.",
  security: [{ bearerAuth: [] }],
  request: {
    params: idParamsSchema,
    body: { content: { "application/json": { schema: cancelTripSchema } } },
  },
  responses: {
    200: successResponse("Trip cancelled successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id or reason"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's rider or driver",
      "Only the trip's rider or driver can cancel it",
    ),
    404: tripNotFound,
    409: errorResponse(
      "The trip can't be cancelled in its status (boarded, already cancelled, ...; a driver can't cancel a pending request)",
      "Can't cancel a trip that is boarded",
    ),
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/accept",
  tags: ["Driver - Trips"],
  summary: "Accept a pending trip request (the trip's driver)",
  description:
    "In one transaction: locks the commute (so simultaneous accepts on it run one at a time and can never hand out the same seat), re-checks that the commute is active, its driver still approved, active and not deleted, the request still pending and unexpired, and a seat left, then holds the trip's total in the rider's wallet and marks it accepted. If the rider's available balance no longer covers the total, nothing is held and the trip stays pending. A request past its expiry is marked expired and refused. Returns the trip as the driver sees it: never the boarding code, but the rider's phone now that it's accepted.",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema },
  responses: {
    200: successResponse("Trip accepted successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's driver (riders and admins included)",
      "Only the trip's driver can accept it",
    ),
    404: tripNotFound,
    409: errorResponse(
      'Not pending (already accepted, declined, cancelled, expired, ...); the commute is paused or its driver is no longer approved, online, active or undeleted ("This commute is not taking bookings"); the commute is full on that date ("This commute is full"); or the rider\'s available balance no longer covers the total ("The rider\'s wallet no longer covers this trip")',
      "Can't accept a trip that is expired",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/decline",
  tags: ["Driver - Trips"],
  summary: "Decline a pending trip request (the trip's driver)",
  description:
    "Only a pending request can be declined; an accepted trip is cancelled with POST /trips/{id}/cancel instead. A pending request holds no money and takes no seat, so nothing moves. The reason (optional) is stored as cancellationReason, with cancelledBy driver.",
  security: [{ bearerAuth: [] }],
  request: {
    params: idParamsSchema,
    body: { content: { "application/json": { schema: declineTripSchema } } },
  },
  responses: {
    200: successResponse("Trip declined successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id or reason"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's driver (riders and admins included)",
      "Only the trip's driver can decline it",
    ),
    404: tripNotFound,
    409: errorResponse(
      "The trip isn't pending (accepted trips are cancelled instead)",
      "Can't decline a trip that is accepted",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/commutes/{id}/trips",
  tags: ["Admin - Trips", "Driver - Trips"],
  summary: "A commute's trips on a date: the driver's manifest (its driver, or commutes: read)",
  description:
    "Every trip on one date's run of the commute (today by default; any date), soonest pickup first, optionally filtered by status and paginated. Each item has the rider's id, full name and photo; the rider's phone only for the commute's driver (never an admin), once the trip is accepted (or boarded, completed). Never a boarding code. Alongside: the commute's capacity, the seats left on that date, and stops, the route sheet of every accepted and boarded rider's pickup and drop-off in route order with their first name (not paginated or filtered). Pending requests past their expiry show as expired, and trips left unfinished trips.staleAfterHours after their scheduled drop-off are settled first (accepted: no_show by the system, hold released; boarded: completed, driver paid).",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema, query: commuteTripsQuerySchema },
  responses: {
    200: successResponse("Commute trips retrieved successfully", commuteManifestSchema),
    400: errorResponse("Invalid commute id, date, status, page or limit"),
    401: unauthorized,
    403: errorResponse(
      "Not the commute's driver and lacking commutes: read",
      "Missing permission: read on commutes",
    ),
    404: errorResponse("No commute has this id", `Commute not found: ${COMMUTE_ID}`),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "put",
  path: "/trips/{id}/location",
  tags: ["Rider - Trips"],
  summary: "Share the rider's location while waiting (the trip's rider)",
  description:
    "The rider's app sends its location every few seconds while the trip is accepted, from trips.boardingEarlyMinutes before the scheduled pickup. The boarding scan needs it: no older than trips.locationMaxAgeSeconds and within trips.boardingRadiusMeters of the driver. Only the latest location is kept; it is shown to nobody. Not in the activity log.",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema, body: locationBody },
  responses: {
    200: successResponse("Location shared successfully", riderLocationSchema),
    400: errorResponse("Invalid trip id, lat or lng"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's rider",
      "Only the trip's rider can share their location for it",
    ),
    404: tripNotFound,
    409: errorResponse(
      'The trip isn\'t accepted ("Can\'t share your location for a trip that is boarded"), or it\'s too early ("You can share your location from 2026-10-01T07:01:00.000Z")',
      "Can't share your location for a trip that is boarded",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/arrived",
  tags: ["Driver - Trips"],
  summary: "Mark arrival at the pickup (the trip's driver)",
  description:
    "The driver, at the pickup point, with their current location. Needs an accepted trip inside the boarding window (trips.boardingEarlyMinutes before the scheduled pickup to trips.boardingLateMinutes after it), and the driver within trips.boardingRadiusMeters of the pickup. Wait time counts from this mark (or from the scheduled pickup, if the driver came early). Only the first mark counts: marking again returns the trip unchanged. Returns the trip as the driver sees it.",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema, body: locationBody },
  responses: {
    200: successResponse("Arrival marked successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id, lat or lng"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's driver (riders and admins included)",
      "Only the trip's driver can mark arrival for it",
    ),
    404: tripNotFound,
    409: errorResponse(
      'Not accepted ("Can\'t mark arrival for a trip that is pending"); outside the boarding window ("Boarding opens at ..." / "Boarding closed at ..."); or too far from the pickup ("You\'re too far from the pickup point")',
      "You're too far from the pickup point",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/board",
  tags: ["Driver - Trips"],
  summary: "Board a rider by scanning their code (drivers)",
  description: [
    "The driver scans the rider's boarding code and sends their own location. Checks, in order: the code belongs to a trip on the caller's commutes (any other code, including another driver's, is the same 404, so codes can't be probed); the trip is accepted; now is inside the boarding window (trips.boardingEarlyMinutes before the scheduled pickup to trips.boardingLateMinutes after it); the driver is within trips.boardingRadiusMeters of the pickup; and the rider's shared location (PUT /trips/{id}/location) is no older than trips.locationMaxAgeSeconds and within trips.boardingRadiusMeters of the driver.",
    "",
    "Then, in one transaction: the hold becomes the trip's charge (a tripCharge of totalAmount), and if the driver marked arrival, waitMinutes records the wait from max(arrival, scheduled pickup) to now. Waiting is free for now, so waitCharge stays 0. driverEarnings is paid on completion. Two simultaneous scans charge once. Returns the trip as the driver sees it (no boarding code).",
  ].join("\n"),
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: boardTripSchema } } } },
  responses: {
    200: successResponse("Rider boarded successfully", tripDetailSchema),
    400: errorResponse("Invalid code, lat or lng"),
    401: unauthorized,
    403: errorResponse("The caller isn't a driver", "Only drivers can board riders"),
    404: errorResponse(
      "No trip on the caller's commutes has this code",
      "No trip found for that code",
    ),
    409: errorResponse(
      'Not accepted ("Can\'t board a trip that is cancelled"); outside the boarding window ("Boarding opens at ..." / "Boarding closed at ..."); the driver too far from the pickup ("You\'re too far from the pickup point"); the rider\'s location missing or stale ("The rider\'s location is out of date: ask them to open the app"); or the rider too far from the driver ("The rider isn\'t close enough to the vehicle")',
      "The rider's location is out of date: ask them to open the app",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/complete",
  tags: ["Driver - Trips"],
  summary: "Complete a boarded trip (the trip's driver)",
  description:
    "Credits the driver with driverEarnings as a pending driverEarning, once (a second or simultaneous complete is refused), records the platform fee plus booking fee on the platform account, and marks the trip completed. The earning sits in the driver's pendingBalance for finance.earningsHoldHours (default 24h) after completion, then is released into their balance. The rider isn't charged again. A boarded trip nobody completes is completed the same way trips.staleAfterHours after its scheduled drop-off, when it is next read.",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema },
  responses: {
    200: successResponse("Trip completed successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's driver (riders and admins included)",
      "Only the trip's driver can complete it",
    ),
    404: tripNotFound,
    409: errorResponse("The trip isn't boarded", "Can't complete a trip that is completed"),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "post",
  path: "/trips/{id}/no-show",
  tags: ["Driver - Trips"],
  summary: "Report that the rider didn't show up (the trip's driver)",
  description:
    'Only for an accepted trip whose driver marked arrival at the pickup (POST /trips/{id}/arrived), once the boarding window has closed (trips.boardingLateMinutes after the scheduled pickup). The rider gets no refund: the held total is charged, and the driver and the platform are paid as for a completed trip. The trip becomes no_show with cancelledBy driver and cancellationReason "Rider did not show up". An accepted trip nobody scans or reports becomes no_show by the system (cancelledBy system) trips.staleAfterHours after its scheduled drop-off, when it is next read: then the hold goes back to the rider and nobody is paid.',
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema },
  responses: {
    200: successResponse("No-show reported successfully", tripDetailSchema),
    400: errorResponse("Invalid trip id"),
    401: unauthorized,
    403: errorResponse(
      "Not the trip's driver (riders and admins included)",
      "Only the trip's driver can report a no-show for it",
    ),
    404: tripNotFound,
    409: errorResponse(
      'The boarding window is still open ("You can report a no-show from ..."), the driver never marked arrival ("You can only report a no-show after marking your arrival"), or the trip isn\'t accepted ("Can\'t report a no-show for a trip that is boarded")',
      "You can report a no-show from 2026-10-01T08:37:00.000Z",
    ),
    429: rateLimitedResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/admin/trips",
  tags: ["Admin - Trips"],
  summary: "List all trips across the platform (admins)",
  description:
    "Allows admins with trips: read to view and filter all trips on the platform by status, rider, driver, commute, date, or search term. Results are paginated and ordered newest first.",
  security: [{ bearerAuth: [] }],
  request: { query: adminListTripsQuerySchema },
  responses: {
    200: successResponse("Trips retrieved successfully", tripListSchema),
    400: errorResponse("Invalid query filter"),
    401: unauthorized,
    403: errorResponse("Missing permission: read on trips"),
  },
});

registry.registerPath({
  method: "get",
  path: "/admin/trips/{id}",
  tags: ["Admin - Trips"],
  summary: "Get everything about one trip (admins)",
  description:
    "Needs trips: read. A full overview: the trip with its fare breakdown, timeline and locations; its commute; the rider and the driver (account status, driver verification) and the vehicle; the whole run (every trip on the same commute and date, with status, so you can see who joined, who was declined or cancelled, and the seats taken); the money (what the rider paid, what the driver received, what is still held, what the platform kept once completed, and every ledger row); and the change history from the audit trail. Left out on purpose: the boarding code, and phone numbers and emails (look the people up with GET /users/{id}, which needs users: read).",
  security: [{ bearerAuth: [] }],
  request: { params: idParamsSchema },
  responses: {
    200: successResponse("Trip retrieved successfully", adminTripDetailSchema),
    400: errorResponse("Invalid trip id"),
    401: unauthorized,
    403: errorResponse("Missing permission: read on trips", "Missing permission: read on trips"),
    404: tripNotFound,
  },
});

registry.registerPath({
  method: "post",
  path: "/admin/trips/{tripId}/cancel",
  tags: ["Admin - Trips"],
  summary: "Cancel any pending or accepted trip (admins)",
  description:
    "Allows admins with trips: delete to cancel a trip. If the trip was accepted, any held funds are released back to the rider's wallet.",
  security: [{ bearerAuth: [] }],
  request: {
    params: tripIdParamsSchema,
    body: { content: { "application/json": { schema: cancelTripSchema } } },
  },
  responses: {
    200: successResponse("Trip cancelled successfully", tripDetailSchema),
    400: errorResponse("Invalid tripId or reason"),
    401: unauthorized,
    403: errorResponse("Missing permission: delete on trips"),
    404: tripNotFound,
    409: errorResponse(
      "The trip can't be cancelled in its status (boarded, already completed/cancelled)",
      "Can't cancel a trip that is boarded",
    ),
  },
});
