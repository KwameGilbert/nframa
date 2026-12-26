import { constants } from "../config/constants/index.js";

export interface Point {
  lat: number;
  lng: number;
}

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

// Great-circle distance in meters.
export function haversineMeters(a: Point, b: Point): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;

  return 2 * constants.maps.EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

// Where a point's projection falls along start->end, as a fraction clamped to 0..1. Uses a flat local plane
// (longitude scaled by cos(latitude)), which is accurate over the distances of a single commute.
export function progressAlong(point: Point, start: Point, end: Point): number {
  const cos = Math.cos(toRadians(start.lat));
  const dx = (end.lng - start.lng) * cos;
  const dy = end.lat - start.lat;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return 0;

  const t = ((point.lng - start.lng) * cos * dx + (point.lat - start.lat) * dy) / lengthSquared;
  return Math.min(1, Math.max(0, t));
}

// The closest spot to a point on the segment start->end, and how far along it is, 0..1.
function closestOn(point: Point, start: Point, end: Point) {
  const t = progressAlong(point, start, end);
  return {
    lat: start.lat + (end.lat - start.lat) * t,
    lng: start.lng + (end.lng - start.lng) * t,
    t,
  };
}

// Google's encoded polyline as points
// (https://developers.google.com/maps/documentation/utilities/polylinealgorithm).
export function decodeLine(encoded: string): Point[] {
  const points: Point[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    lat += next();
    lng += next();
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

// Google's polyline encoding, the reverse of decodeLine.
export function encodeLine(points: Point[]): string {
  let out = "";
  const write = (delta: number) => {
    let value = delta < 0 ? ~(delta << 1) : delta << 1;
    while (value >= 0x20) {
      out += String.fromCharCode((0x20 | (value & 0x1f)) + 63);
      value >>= 5;
    }
    out += String.fromCharCode(value + 63);
  };
  let last = { lat: 0, lng: 0 };
  for (const point of points) {
    const next = { lat: Math.round(point.lat * 1e5), lng: Math.round(point.lng * 1e5) };
    write(next.lat - last.lat);
    write(next.lng - last.lng);
    last = next;
  }
  return out;
}

// The line without the points that are within toleranceMeters of what's left (Ramer-Douglas-Peucker). Iterative, as a
// long road has thousands of points.
export function simplifyLine(line: Point[], toleranceMeters: number): Point[] {
  const keep = new Set([0, line.length - 1]);
  const stretches: [number, number][] = [[0, line.length - 1]];
  for (let stretch = stretches.pop(); stretch; stretch = stretches.pop()) {
    const [first, last] = stretch;
    let furthest = 0;
    let index = -1;
    for (let i = first + 1; i < last; i++) {
      const point = line[i] as Point;
      const spot = closestOn(point, line[first] as Point, line[last] as Point);
      const away = haversineMeters(point, spot);
      if (away > furthest) [furthest, index] = [away, i];
    }
    if (furthest > toleranceMeters) {
      keep.add(index);
      stretches.push([first, index], [index, last]);
    }
  }
  return line.filter((_, i) => keep.has(i));
}

// A spot on a line: how far the point it was found for is from it, and how far along the line it is (in
// metres, and as a share of the whole, 0..1).
export interface LineSpot extends Point {
  metersAway: number;
  metersAlong: number;
  progress: number;
}

// The closest spot each time the line passes within reachMeters of a point: usually one, more where a road comes
// back past the same place. An infinite reach gives the single closest spot.
export function spotsNear(point: Point, line: Point[], reachMeters: number): LineSpot[] {
  const spots: LineSpot[] = [];
  let pass: LineSpot | null = null;
  let travelled = 0;
  for (let i = 1; i < line.length; i++) {
    const from = line[i - 1] as Point;
    const to = line[i] as Point;
    const length = haversineMeters(from, to);
    // Out of reach where the two segments meet: the road left and is coming back.
    if (haversineMeters(point, from) > reachMeters) pass = null;
    const { t, ...spot } = closestOn(point, from, to);
    const metersAlong = travelled + length * t;
    const metersAway = haversineMeters(point, spot);
    if (metersAway > reachMeters) {
      pass = null;
    } else if (!pass) {
      pass = { ...spot, metersAway, metersAlong, progress: 0 };
      spots.push(pass);
    } else if (metersAway < pass.metersAway) {
      Object.assign(pass, spot, { metersAway, metersAlong });
    }
    travelled += length;
  }
  for (const spot of spots) spot.progress = travelled > 0 ? spot.metersAlong / travelled : 0;
  return spots;
}
