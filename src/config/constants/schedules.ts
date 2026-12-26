// How often each background job runs. Every one also runs once at startup.
import { HOUR_MS, MINUTE_MS } from "./time.js";

// Hourly: a commute without its road is checked against the straight line until then.
export const REFRESH_COMMUTE_ROUTES_EVERY_MS = HOUR_MS;
// Releases held earnings, expires unanswered requests and rechecks payouts, so each is at most this late.
export const EARNINGS_SWEEP_EVERY_MS = 10 * MINUTE_MS;
export const CHECK_PUSH_RECEIPTS_EVERY_MS = MINUTE_MS;
