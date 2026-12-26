// Money: the currency, and how payouts and held earnings are worked through.
import { DAY_MS, MINUTE_MS } from "./time.js";

export const CURRENCY = "GHS";

// Sending takes seconds; anything older without a result is looked up by the sweep.
export const PAYOUT_RECHECK_AFTER_MS = 5 * MINUTE_MS;
// A gateway may not know a transfer yet just after we started it. Still unknown a day later, it was never started.
export const PAYOUT_NEVER_STARTED_AFTER_MS = DAY_MS;

// How many held driver credits are released per run.
export const EARNINGS_RELEASE_BATCH = 500;

// How many days the finance page's cash flow chart covers.
export const CASH_FLOW_DAYS = 7;
