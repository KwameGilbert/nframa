// Texts, pushes and broadcasts.
import { MINUTE_MS } from "./time.js";

// The longest text a broadcast may be, in billed messages.
export const SMS_MAX_SEGMENTS = 3;

// How long a push's delivery receipt is kept.
export const PUSH_RECEIPT_RETENTION_DAYS = 7;

// How soon and how far ahead a broadcast can be scheduled.
export const BROADCAST_MIN_LEAD_MS = MINUTE_MS;
export const BROADCAST_MAX_DAYS_AHEAD = 90;
