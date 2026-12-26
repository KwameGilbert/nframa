import { constants } from "../config/constants/index.js";
import { tripModel } from "../models/trip.model.js";
import { defineCron } from "./defineCron.js";

// Expires requests nobody paid for or answered, which gives a paid one's money back without waiting for a read.
export const expireTripRequestsCron = defineCron({
  name: "expireTripRequests",
  schedule: constants.schedules.CRON_SCHEDULES.EXPIRE_TRIP_REQUESTS,
  run: async () => ({ expired: await tripModel.expireStale() }),
});
