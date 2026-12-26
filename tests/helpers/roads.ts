import type { Point } from "../../src/services/geo.js";

// The roads the Google mock (tests/setup.ts) answers with, by where they start: add one before creating a commute
// there. Anywhere else it knows no road, so the commute follows the straight line.
export const roads = new Map<string, Point[]>();

export const roadKey = ({ lat, lng }: Point) => `${lat},${lng}`;
