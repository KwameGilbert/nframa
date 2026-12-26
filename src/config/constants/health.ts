// A database that takes longer than this to answer `select 1` counts as down.
import { SECOND_MS } from "./time.js";

export const DB_CHECK_TIMEOUT_MS = 3 * SECOND_MS;
