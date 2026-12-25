import type { Request, Response } from "express";
import { WAIT_CHARGES_ENABLED } from "../config/features.js";
import { calculateFare, getFareSettings } from "../services/fare.service.js";
import { getRoute } from "../services/maps.service.js";
import { sendSuccess } from "../utils/response.js";
import type { EstimateFareInput } from "../schemas/fare.schema.js";

export async function estimateFare(req: Request, res: Response) {
  const { pickup, dropoff, waitMinutes } = req.validated.body as EstimateFareInput;

  const [route, settings] = await Promise.all([getRoute(pickup, dropoff), getFareSettings()]);
  const { currency, ...breakdown } = calculateFare(
    { ...route, waitMinutes: WAIT_CHARGES_ENABLED ? waitMinutes : 0 },
    settings,
  );

  sendSuccess(res, "Fare estimated successfully", {
    distanceMeters: route.distanceMeters,
    durationSeconds: route.durationSeconds,
    routeSource: route.source,
    currency,
    breakdown,
  });
}
