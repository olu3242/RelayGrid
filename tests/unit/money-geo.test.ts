import { describe, expect, it } from "vitest";
import { applyBps, assertCents, ceilCents, formatUsd, roundCents, splitEvenly } from "@/lib/money";
import { ApproximateTravel, FallbackTravel, approxRoadMiles, haversineMiles, type TravelProvider } from "@/domains/geo";

describe("money (integer cents, deterministic rounding)", () => {
  it("rejects fractional cents", () => {
    expect(() => assertCents(10.5)).toThrow(/integer/);
    expect(() => applyBps(1001.1, 100)).toThrow();
  });
  it("applies bps half-up, symmetric for negatives", () => {
    expect(applyBps(1000, 290)).toBe(29);
    expect(applyBps(50, 1000)).toBe(5);
    expect(applyBps(5, 1000)).toBe(1); // 0.5 -> 1
    expect(applyBps(-5, 1000)).toBe(-1);
    expect(applyBps(15, 1000)).toBe(2); // 1.5 -> 2
  });
  it("rounds and ceils cents deterministically", () => {
    expect(roundCents(2.5)).toBe(3);
    expect(roundCents(-2.5)).toBe(-3);
    expect(ceilCents(110.0000000001)).toBe(110); // float noise does not bump
    expect(ceilCents(110.01)).toBe(111);
  });
  it("splits evenly with remainder to earliest parts and conserves the total", () => {
    expect(splitEvenly(1001, 3)).toEqual([334, 334, 333]);
    expect(splitEvenly(1001, 3).reduce((a, b) => a + b)).toBe(1001);
    expect(() => splitEvenly(100, 0)).toThrow();
  });
  it("formats USD", () => {
    expect(formatUsd(123456)).toBe("$1,234.56");
    expect(formatUsd(-5)).toBe("-$0.05");
  });
});

describe("geo", () => {
  const a = { lat: 29.4241, lng: -98.4936 }; // downtown San Antonio
  const b = { lat: 29.4889, lng: -98.4602 }; // Alamo Heights area
  it("haversine is symmetric and plausible", () => {
    const d = haversineMiles(a, b);
    expect(d).toBeCloseTo(haversineMiles(b, a), 9);
    expect(d).toBeGreaterThan(4);
    expect(d).toBeLessThan(6);
  });
  it("road miles = haversine x detour, 3dp (mirrors app_private.road_miles)", () => {
    const r = approxRoadMiles(a, b);
    expect(r).toBe(Math.round(haversineMiles(a, b) * 1.3 * 1000) / 1000);
  });
  it("G19: fallback travel degrades to approximate and labels it", () => {
    const broken: TravelProvider = { source: "provider", miles: () => { throw new Error("down"); }, minutes: () => 0 };
    const t = new FallbackTravel(broken, new ApproximateTravel());
    expect(t.source).toBe("provider");
    expect(t.miles(a, b)).toBe(approxRoadMiles(a, b));
    expect(t.degraded).toBe(true);
    expect(t.source).toBe("approximate");
  });
});

import { chicagoLocalToIso } from "@/lib/time";
describe("time", () => {
  it("interprets datetime-local as America/Chicago (CST and CDT)", () => {
    expect(chicagoLocalToIso("2026-12-15T09:00")).toBe("2026-12-15T15:00:00.000Z");
    expect(chicagoLocalToIso("2026-07-15T09:00")).toBe("2026-07-15T14:00:00.000Z");
    expect(() => chicagoLocalToIso("nope")).toThrow();
  });
});
