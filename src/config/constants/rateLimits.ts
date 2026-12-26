// The window every limit counts over. How many requests each route allows is in middlewares/rateLimit.ts.
import { MINUTE_MS, SECOND_MS } from "./time.js";

export const WINDOW_MS = 15 * MINUTE_MS;

// Support chat events per window. Per account across all its sockets, like the HTTP limiters (which never see socket
// traffic).
export const SUPPORT_SOCKET_LIMITS = { send: 120, read: 300 } as const;
// "Typing" is passed on at most this often.
export const TYPING_THROTTLE_MS = 3 * SECOND_MS;
