// Trip statuses and ways to pay, and the groups of statuses the code asks about.

export const TRIP_STATUSES = [
  "awaiting_payment",
  "pending",
  "accepted",
  "declined",
  "cancelled",
  "boarded",
  "completed",
  "no_show",
  "expired",
] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

// wallet: held from the balance when the driver accepts. mobile_money: paid on the payment gateway's page when booking,
// before the driver sees it.
export const TRIP_PAYMENT_METHODS = ["wallet", "mobile_money"] as const;
export type TripPaymentMethod = (typeof TRIP_PAYMENT_METHODS)[number];

// A seat is used only once the trip is accepted; a pending request doesn't take one. From then on the rider may also
// call the driver and look for the plate.
export const SEAT_STATUSES: TripStatus[] = ["accepted", "boarded", "completed"];
// Trips still in play: at most one per rider, commute and date (trips_one_active_per_rider).
export const ACTIVE_STATUSES: TripStatus[] = ["awaiting_payment", "pending", "accepted", "boarded"];
// Riders who hold a seat and haven't been dropped off yet: they're the stops on a run.
export const ON_BOARD_STATUSES: TripStatus[] = ["accepted", "boarded"];
