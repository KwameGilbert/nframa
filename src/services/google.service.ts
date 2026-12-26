import { constants } from "../config/constants/index.js";
import { decodeLine, encodeLine, simplifyLine, type Point } from "./geo.js";

interface DirectionsResponse {
  status: string;
  error_message?: string;
  routes?: {
    legs?: {
      distance: { value: number };
      duration: { value: number };
      steps?: { polyline?: { points?: string } }[];
    }[];
  }[];
}

// The whole road, from each step's own line: the route's overview line is only approximate.
function roadOf(steps: { polyline?: { points?: string } }[]): string | null {
  const points = steps.flatMap((step) => decodeLine(step.polyline?.points ?? ""));
  return points.length > 1
    ? encodeLine(simplifyLine(points, constants.maps.ROUTE_SIMPLIFY_METERS))
    : null;
}

// Google Directions driving distance and duration, and the road as an encoded polyline. Throws on anything but a usable
// route, so the caller can fall back. This is the only file that knows Google's API.
export async function getGoogleRoute(origin: Point, destination: Point) {
  const url = new URL(constants.providers.GOOGLE.DIRECTIONS_URL);
  url.search = new URLSearchParams({
    origin: `${origin.lat},${origin.lng}`,
    destination: `${destination.lat},${destination.lng}`,
    mode: "driving",
    key: process.env.GOOGLE_MAPS_API_KEY ?? "",
  }).toString();

  const res = await fetch(url, {
    signal: AbortSignal.timeout(constants.providers.GOOGLE.TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Google Directions responded ${res.status}`);
  }

  const body = (await res.json()) as DirectionsResponse;
  const leg = body.routes?.[0]?.legs?.[0];
  if (body.status !== "OK" || !leg) {
    throw new Error(
      `Google Directions: ${body.status}${body.error_message ? ` (${body.error_message})` : ""}`,
    );
  }

  return {
    distanceMeters: leg.distance.value,
    durationSeconds: leg.duration.value,
    line: roadOf(leg.steps ?? []),
  };
}
