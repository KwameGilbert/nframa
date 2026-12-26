import * as auth from "./auth.js";
import * as health from "./health.js";
import * as maps from "./maps.js";
import * as messaging from "./messaging.js";
import * as payments from "./payments.js";
import * as providers from "./providers.js";
import * as rateLimits from "./rateLimits.js";
import * as schedules from "./schedules.js";
import * as sos from "./sos.js";
import * as support from "./support.js";
import * as time from "./time.js";
import * as trips from "./trips.js";
import * as uploads from "./uploads.js";

// Every constant under one import, grouped by topic: constants.trips.SEAT_STATUSES, constants.time.DAY_MS. Add new topic
// files here. Types (TripStatus) are imported straight from their topic file. Only plain values belong here: what an admin
// can change is in config/tripSettings.ts, and keys and secrets come from the environment.
export const constants = {
  auth,
  health,
  maps,
  messaging,
  payments,
  providers,
  rateLimits,
  schedules,
  sos,
  support,
  time,
  trips,
  uploads,
};
