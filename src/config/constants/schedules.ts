// When each background job (src/crons) runs, as cron expressions read in UTC, which is Ghana time.
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from "./time.js";

export const CRON_SCHEDULES = {
  // Every minute, so a payment whose webhook was lost is found before its trips expire (trips.paymentExpiryMinutes).
  CHECK_RECENT_PAYMENTS: "* * * * *",
  // Every 30 minutes: by now most are checkouts nobody finished.
  CHECK_OLDER_PAYMENTS: "*/30 * * * *",
  // Every minute, so money that didn't arrive is back in the wallet soon after the gateway knows.
  CHECK_SENT_WITHDRAWALS: "* * * * *",
  // Hourly, at quarter past, clear of the older payments' checks.
  ALERT_ABOUT_STUCK_MONEY: "15 * * * *",
  // Every 10 minutes: a held credit is released at most this long after its availableAt.
  RELEASE_DUE_EARNINGS: "*/10 * * * *",
  // Every minute, so a rider whose paid request nobody answered gets the money back on time.
  EXPIRE_TRIP_REQUESTS: "* * * * *",
  // Every minute: a push's receipt is ready about 15 minutes after it was sent.
  CHECK_PUSH_RECEIPTS: "* * * * *",
  // Every 10 minutes: a commute without its road is checked against the straight line until then. Costs nothing when
  // no road is due.
  REFRESH_COMMUTE_ROUTES: "*/10 * * * *",
} as const;

// How long a job waits to connect for its lock before the run counts as failed.
export const CRON_LOCK_CONNECT_TIMEOUT_MS = 10 * SECOND_MS;
// How long the process waits for running jobs when it's told to stop: longer than a gateway call can take (10 seconds).
// Docker kills a container after 10 seconds unless it's started with a longer --stop-timeout.
export const CRON_STOP_TIMEOUT_MS = 15 * SECOND_MS;

// How old a payment is when it's first checked (Hubtel's rule: check when no result came within 5 minutes), when it
// moves to the less frequent check, and when staff are told instead.
export const PAYMENT_CHECK_AFTER_MS = 5 * MINUTE_MS;
export const PAYMENT_OLDER_AFTER_MS = HOUR_MS;
export const PAYMENT_STUCK_AFTER_MS = 2 * DAY_MS;
