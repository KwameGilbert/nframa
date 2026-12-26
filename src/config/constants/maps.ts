// Distances on the earth, and how long a commute's road is kept.

export const EARTH_RADIUS_METERS = 6_371_000;
// A degree of latitude, anywhere.
export const METERS_PER_DEGREE = 111_320;

// Google's terms let its coordinates be kept for 30 days: roads in use are fetched again before that, and any other
// (a paused commute's) is dropped.
export const ROUTE_REFRESH_AFTER_DAYS = 25;
export const ROUTE_DROP_AFTER_DAYS = 29;
// How long after Google had no road for a commute it's asked again: 6 hours.
export const ROUTE_RETRY_AFTER_DAYS = 0.25;
// How many commutes' roads are fetched per run.
export const ROUTE_REFRESH_BATCH = 50;

// Points of a road that make less difference than this are left out, so it stays short enough to send to phones.
export const ROUTE_SIMPLIFY_METERS = 10;
// Choosing between two places to get on or off: a metre on foot counts as this many in the car.
export const RIDE_METERS_PER_WALK_METER = 50;
