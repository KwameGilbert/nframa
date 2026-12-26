import { createLogger } from "../config/logger.js";
import type { CommuteRoute } from "../models/driverCommute.model.js";
import { settingModel } from "../models/setting.model.js";
import { decodeLine, haversineMeters, type Point } from "./geo.js";
import { getGoogleRoute } from "./google.service.js";

const log = createLogger("app");

export interface Route {
  distanceMeters: number;
  durationSeconds: number;
  // The road as an encoded polyline; null when only the straight line is known.
  line: string | null;
  source: "google" | "haversine";
}

// Google's driving route when GOOGLE_MAPS_API_KEY is set and the call works; otherwise the straight-line
// distance, with the duration estimated at trips.fallbackSpeedKmh.
export async function getRoute(origin: Point, destination: Point): Promise<Route> {
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      return { ...(await getGoogleRoute(origin, destination)), source: "google" };
    } catch (err) {
      log.warn({ err }, "Google Directions failed, falling back to straight-line distance");
    }
  }

  const speedKmh = await settingModel.getValue("trips.fallbackSpeedKmh");
  const distanceMeters = Math.round(haversineMeters(origin, destination));

  return {
    distanceMeters,
    durationSeconds: Math.round(distanceMeters / 1000 / (speedKmh / 3600)),
    line: null,
    source: "haversine",
  };
}

// The driving route from a commute's start to its end, as the columns the commute stores.
export async function commuteRoute(c: {
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
}): Promise<CommuteRoute & { distanceMeters: number; durationSeconds: number }> {
  const start = { lat: c.startLat, lng: c.startLng };
  const end = { lat: c.endLat, lng: c.endLng };
  const { distanceMeters, durationSeconds, line } = await getRoute(start, end);
  const points = [start, end, ...(line ? decodeLine(line) : [])];
  const lats = points.map((point) => point.lat);
  const lngs = points.map((point) => point.lng);

  return {
    distanceMeters,
    durationSeconds,
    routeLine: line,
    routeSavedAt: line ? new Date() : null,
    routeSouth: Math.min(...lats),
    routeWest: Math.min(...lngs),
    routeNorth: Math.max(...lats),
    routeEast: Math.max(...lngs),
  };
}
