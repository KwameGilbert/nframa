import { describe, expect, it } from "vitest";
import {
  decodeLine,
  encodeLine,
  haversineMeters,
  progressAlong,
  simplifyLine,
  spotsNear,
} from "../src/services/geo.js";

// On the equator 0.02 degrees of longitude is about 2,224 m, and 0.005 degrees of latitude about 556 m.
const start = { lat: 0, lng: 0 };
const end = { lat: 0, lng: 0.02 };

describe("haversineMeters", () => {
  it("is 0 for the same point", () => {
    expect(haversineMeters(start, start)).toBe(0);
  });

  it("measures a degree of latitude as about 111.2 km", () => {
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111_195, -2);
  });

  it("is the same in both directions, and right for Accra Mall to Oxford Street", () => {
    const accraMall = { lat: 5.6224, lng: -0.1737 };
    const osu = { lat: 5.556, lng: -0.182 };

    expect(haversineMeters(accraMall, osu)).toBe(haversineMeters(osu, accraMall));
    expect(haversineMeters(accraMall, osu)).toBeGreaterThan(7300);
    expect(haversineMeters(accraMall, osu)).toBeLessThan(7500);
  });
});

describe("progressAlong", () => {
  it("is 0 at the start, 1 at the end, and 0.5 halfway", () => {
    expect(progressAlong(start, start, end)).toBe(0);
    expect(progressAlong(end, start, end)).toBe(1);
    expect(progressAlong({ lat: 0, lng: 0.01 }, start, end)).toBeCloseTo(0.5, 5);
  });

  it("projects a point off the line onto it", () => {
    expect(progressAlong({ lat: 0.005, lng: 0.005 }, start, end)).toBeCloseTo(0.25, 5);
  });

  it("clamps points beyond either end", () => {
    expect(progressAlong({ lat: 0, lng: -0.01 }, start, end)).toBe(0);
    expect(progressAlong({ lat: 0, lng: 0.05 }, start, end)).toBe(1);
  });

  it("is 0 for a segment with no length", () => {
    expect(progressAlong({ lat: 1, lng: 1 }, start, start)).toBe(0);
  });
});

describe("decodeLine", () => {
  it("reads Google's own example", () => {
    expect(decodeLine("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual([
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ]);
  });

  it("reads back what encodeLine writes", () => {
    const line = [
      { lat: 5.6224, lng: -0.1737 },
      { lat: 5.6, lng: 0 },
      { lat: -1.25, lng: 0.00001 },
    ];
    expect(decodeLine(encodeLine(line))).toEqual(line);
    expect(decodeLine("")).toEqual([]);
  });
});

describe("simplifyLine", () => {
  it("drops points that make no difference and keeps the bends", () => {
    const corner = { lat: 0, lng: 0.02 };
    const last = { lat: 0.02, lng: 0.02 };
    // 1 metre and 50 metres off the straight.
    const line = [start, { lat: 0.00001, lng: 0.01 }, corner, { lat: 0.01, lng: 0.02045 }, last];
    expect(simplifyLine(line, 10)).toEqual([start, corner, line[3], last]);
    expect(simplifyLine([start, last], 10)).toEqual([start, last]);
  });
});

describe("spotsNear", () => {
  // East for 0.02 degrees, then north for 0.02: about 2.2 km each way.
  const corner = { lat: 0, lng: 0.02 };
  const bent = [start, corner, { lat: 0.02, lng: 0.02 }];

  it("finds the closest spot, how far away it is and how far along", () => {
    const [spot, ...others] = spotsNear({ lat: 0.001, lng: 0.01 }, bent, 500);
    expect(others).toEqual([]);
    expect(spot?.metersAway).toBeCloseTo(111, 0);
    expect(spot?.progress).toBeCloseTo(0.25, 5);
    expect(spot?.lng).toBeCloseTo(0.01, 6);
  });

  it("follows the bend: the corner is halfway, and the straight line between the ends isn't the road", () => {
    expect(spotsNear(corner, bent, 10)[0]?.progress).toBeCloseTo(0.5, 5);
    expect(spotsNear({ lat: 0.01, lng: 0.01 }, bent, 1000)).toEqual([]);
    expect(spotsNear({ lat: 0.01, lng: 0.01 }, bent, Infinity)[0]?.metersAway).toBeCloseTo(
      1112,
      -1,
    );
  });

  it("gives one spot per pass when the road comes back past a place", () => {
    const back = [start, corner, { lat: 0.01, lng: 0.02 }, { lat: 0.01, lng: 0.005 }];
    const spots = spotsNear({ lat: 0.004, lng: 0.01 }, back, 700);
    expect(spots).toHaveLength(2);
    expect(spots[0]!.progress).toBeLessThan(spots[1]!.progress);
    expect(spots[0]!.metersAway).toBeCloseTo(445, -1);
    expect(spots[1]!.metersAway).toBeCloseTo(667, -1);
  });

  it("copes with a line of no length, or no line", () => {
    expect(spotsNear(start, [start, start], 10)[0]).toMatchObject({ metersAway: 0, progress: 0 });
    expect(spotsNear(start, [], Infinity)).toEqual([]);
  });
});
