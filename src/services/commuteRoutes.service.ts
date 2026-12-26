import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { driverCommuteModel } from "../models/driverCommute.model.js";
import { commuteRoute } from "./maps.service.js";

const logger = createLogger("app");

const daysAgo = (days: number) => new Date(Date.now() - days * constants.time.DAY_MS);

// Fetches the road of active commutes that have none yet (made before roads were saved, or while Google was
// unavailable; one Google has no road for is asked about again after 6 hours) or an old one. Until a commute has its
// road, stops are checked against the straight line. criteria narrows it to one driver's commutes (tests).
export async function refreshCommuteRoutes(criteria: { userId?: string } = {}): Promise<number> {
  let saved = 0;
  if (process.env.GOOGLE_MAPS_API_KEY) {
    const due = await driverCommuteModel.needingRoute(criteria, {
      savedBefore: daysAgo(constants.maps.ROUTE_REFRESH_AFTER_DAYS),
      triedBefore: daysAgo(constants.maps.ROUTE_RETRY_AFTER_DAYS),
      limit: constants.maps.ROUTE_REFRESH_BATCH,
    });
    for (const commute of due) {
      const route = await commuteRoute(commute);
      if (route.routeLine) {
        await driverCommuteModel.saveRoute(commute, route);
        saved++;
      } else if (!commute.routeLine) {
        // One from before distances were saved at least gets the straight-line ones.
        await driverCommuteModel.saveRoute(commute, {
          ...(commute.distanceMeters === null && route),
          routeSavedAt: new Date(),
        });
      }
    }
  }
  await driverCommuteModel.dropRoutesSavedBefore(
    criteria,
    daysAgo(constants.maps.ROUTE_DROP_AFTER_DAYS),
  );
  return saved;
}

// Runs at startup, then hourly.
export function startCommuteRouteRefresh(): void {
  const run = () => {
    refreshCommuteRoutes()
      .then((saved) => {
        if (saved > 0) logger.info({ saved }, "Saved commute routes");
      })
      .catch((err: unknown) => logger.warn({ err }, "Error refreshing commute routes"));
  };
  run();
  setInterval(run, constants.schedules.REFRESH_COMMUTE_ROUTES_EVERY_MS);
}
