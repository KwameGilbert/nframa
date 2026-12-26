import { constants } from "../config/constants/index.js";
import { refreshCommuteRoutes } from "../services/commuteRoutes.service.js";
import { defineCron } from "./defineCron.js";

// Fetches the roads commutes follow, where missing or old.
export const refreshCommuteRoutesCron = defineCron({
  name: "refreshCommuteRoutes",
  schedule: constants.schedules.CRON_SCHEDULES.REFRESH_COMMUTE_ROUTES,
  run: async () => ({ saved: await refreshCommuteRoutes() }),
});
