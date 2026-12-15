import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { ApproximateRouting, FallbackRouting, OsrmRouting, type RouteEstimate } from "@/server/adapters/routing";

/**
 * B60 — the routing adapter against the REAL OSRM engine (osrm-routed v5.26.0, MLD) loaded with a SYNTHETIC grid at
 * Null Island (scripts/osrm/synthetic-grid.py). It proves the HTTP contract, the quality labels and the far-snap guard
 * on the actual engine. It is not a San Antonio measurement: no real map extract could be downloaded (BLOCKED_EXTERNAL).
 * Opt-in: scripts/osrm/verify-local.sh sets OSRM_LIVE_URL and runs this file; without it the suite is skipped (and says so).
 */
const URL = process.env.OSRM_LIVE_URL;
const R = 6372797.560856;                                   // OSRM's earth radius (util/coordinate_calculation)
const hav = (a: [number, number], b: [number, number]) => {
  const rad = Math.PI / 180, dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const STEP = 0.01;
/** Expected grid distance: go along latitude 0 (longest east-west blocks are at the equator; OSRM takes any shortest path). */
const manhattan = (from: [number, number], to: [number, number]) => hav(from, [from[0], to[1]]) + hav([from[0], to[1]], to);
const OFF = new Date("2026-12-15T17:00:00Z"), PEAK = new Date("2026-12-15T13:30:00Z");
const results: Record<string, unknown> = {};
const keep = (k: string, r: RouteEstimate, expectedMeters?: number) => { results[k] = { ...r, computedAt: undefined, expectedMiles: expectedMeters ? +(expectedMeters / 1609.344).toFixed(2) : undefined }; };

afterAll(async () => {
  if (!URL) return;
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/osrm-local-contract.json", JSON.stringify({
    generated_by: "tests/unit/osrm-live.test.ts via scripts/osrm/verify-local.sh", engine: "osrm-routed v5.26.0 (MLD, car.lua v5.26.0)",
    graph: "SYNTHETIC 6x6 grid at Null Island, 0.01 deg blocks — not a real place, not a San Antonio measurement", results }, null, 2) + "\n");
});

describe.skipIf(!URL)("B60 OSRM adapter against the real engine (synthetic graph)", () => {
  const o = () => new OsrmRouting(URL!, { timeoutMs: 5000 });
  it("corner to corner equals the grid's road distance (not the straight line) and is labelled ROAD_NETWORK_LOCAL", async () => {
    const r = await o().route([{ lat: 0, lng: 0 }, { lat: 5 * STEP, lng: 5 * STEP }], OFF);
    const expected = manhattan([0, 0], [5 * STEP, 5 * STEP]);
    keep("corner_to_corner", r, expected);
    expect(r.distanceQuality).toBe("ROAD_NETWORK_LOCAL");
    expect(r.durationQuality).toBe("APPROXIMATE");
    expect(Math.abs(r.distanceMiles! - expected / 1609.344)).toBeLessThan(0.01 + 0.005 * expected / 1609.344);
    expect(r.distanceMiles!).toBeGreaterThan(1.3 * hav([0, 0], [5 * STEP, 5 * STEP]) / 1609.344);
    expect(r.maxSnapMeters).toBe(0);
  });
  it("multi-stop routes sum their legs", async () => {
    const pts = [{ lat: 0, lng: 0 }, { lat: 0, lng: 2 * STEP }, { lat: 2 * STEP, lng: 2 * STEP }];
    const r = await o().route(pts, OFF);
    const expected = hav([0, 0], [0, 2 * STEP]) + hav([0, 2 * STEP], [2 * STEP, 2 * STEP]);
    keep("multi_stop", r, expected);
    expect(Math.abs(r.distanceMiles! - expected / 1609.344)).toBeLessThanOrEqual(0.01);
  });
  it("a mid-block point snaps a few metres and stays a road measurement", async () => {
    const r = await o().route([{ lat: 0.0003, lng: 0.005 }, { lat: 3 * STEP, lng: 0 }], OFF);
    keep("mid_block_snap", r);
    expect(r.distanceQuality).toBe("ROAD_NETWORK_LOCAL");
    expect(r.maxSnapMeters!).toBeGreaterThan(20);
    expect(r.maxSnapMeters!).toBeLessThan(60);
  });
  it("a point off the loaded network is UNAVAILABLE (the engine itself answers Ok)", async () => {
    const r = await o().route([{ lat: 0, lng: 0 }, { lat: 1, lng: 1 }], OFF);
    keep("off_network", r);
    expect(r.distanceQuality).toBe("UNAVAILABLE");
    expect(r.maxSnapMeters!).toBeGreaterThan(100_000);
    const fb = await new FallbackRouting(o(), new ApproximateRouting()).route([{ lat: 0, lng: 0 }, { lat: 1, lng: 1 }], OFF);
    expect(fb.distanceQuality).toBe("APPROXIMATE");
  });
  it("peak duration applies the disclosed congestion assumption; free-flow is the engine's", async () => {
    const off = await o().route([{ lat: 0, lng: 0 }, { lat: 0, lng: 3 * STEP }], OFF), pk = await o().route([{ lat: 0, lng: 0 }, { lat: 0, lng: 3 * STEP }], PEAK);
    keep("peak", pk);
    expect(pk.distanceMiles).toBe(off.distanceMiles);
    expect(pk.durationMinutes!).toBeGreaterThan(off.durationMinutes!);
    expect(pk.fallbackReason).toMatch(/peak assumption/);
  });
  it("an engine that stops answering falls back to a labelled approximation", async () => {
    const dead = new OsrmRouting("http://127.0.0.1:9", { timeoutMs: 500 });
    const r = await new FallbackRouting(dead, new ApproximateRouting()).route([{ lat: 0, lng: 0 }, { lat: 0, lng: STEP }], OFF);
    keep("engine_down", r);
    expect(r.distanceQuality).toBe("APPROXIMATE");
    expect(r.fallbackReason).toMatch(/used approximate/);
  });
});

describe.runIf(!URL)("B60 OSRM live contract", () => {
  it("is skipped without OSRM_LIVE_URL (run scripts/osrm/verify-local.sh)", () => { expect(URL).toBeUndefined(); });
});
