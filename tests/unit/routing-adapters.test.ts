import { describe, expect, it } from "vitest";
import { ApproximateRouting, FallbackRouting, NominatimGeocoder, OsrmRouting, routingFromEnv, SA_TEST_POINTS as P, trafficPeriod } from "@/server/adapters/routing";

// Synthetic responses shaped like the OSRM v5 /route API (contract fixtures; not real San Antonio measurements).
// Real OSRM always returns one waypoint per input with its snap distance in metres (verified against osrm-routed v5.26, B60).
const osrmOk = (meters: number, seconds: number, snaps: number[] = [3.2, 7.9]) => async () =>
  new Response(JSON.stringify({ code: "Ok", routes: [{ distance: meters, duration: seconds }], waypoints: snaps.map((d) => ({ distance: d })) }), { status: 200 });
const PEAK = new Date("2026-12-15T13:30:00Z"); // Tue 07:30 America/Chicago
const OFF = new Date("2026-12-15T17:00:00Z"); // Tue 11:00

describe("B23 routing adapters", () => {
  it("classifies San Antonio peak / off-peak", () => {
    expect(trafficPeriod(PEAK)).toBe("peak");
    expect(trafficPeriod(OFF)).toBe("off_peak");
    expect(trafficPeriod(new Date("2026-12-19T13:30:00Z"))).toBe("off_peak"); // Saturday
  });
  it("approximate adapter labels quality APPROXIMATE with a 25% band and slower peak durations (G24 geography)", async () => {
    const a = new ApproximateRouting(13000);
    const pairs: [string, string][] = [["downtown", "medical_center"], ["downtown", "airport"], ["airport", "stone_oak"], ["medical_center", "northwest"], ["downtown", "south"], ["south", "stone_oak"]];
    for (const [x, y] of pairs) {
      const off = await a.route([P[x]!, P[y]!], OFF), peak = await a.route([P[x]!, P[y]!], PEAK);
      expect(off.distanceQuality).toBe("APPROXIMATE");
      expect(off.uncertaintyPct).toBe(25);
      expect(peak.distanceMiles).toBe(off.distanceMiles);
      expect(peak.durationMinutes!).toBeGreaterThan(off.durationMinutes!);
    }
    const cross = await a.route([P.south!, P.stone_oak!], OFF);
    expect(cross.distanceMiles!).toBeGreaterThan(15); // cross-city sanity bound
    expect((await a.route([P.downtown!], OFF)).distanceQuality).toBe("UNAVAILABLE");
  });
  it("OSRM adapter: road-network distance is ROAD_NETWORK_LOCAL; durations stay APPROXIMATE (no live traffic)", async () => {
    let url = "";
    const o = new OsrmRouting("http://osrm.local:5000/", { fetchImpl: (async (u: string) => { url = u; return osrmOk(16093.44, 1200)(); }) as typeof fetch });
    const r = await o.route([P.downtown!, P.airport!], OFF);
    expect(url).toBe("http://osrm.local:5000/route/v1/driving/-98.486100,29.426000;-98.469800,29.533700?overview=false&alternatives=false&steps=false");
    expect(r).toMatchObject({ distanceMiles: 10, durationMinutes: 20, distanceQuality: "ROAD_NETWORK_LOCAL", durationQuality: "APPROXIMATE", providerStatus: "ok", uncertaintyPct: 5 });
    const pk = await o.route([P.downtown!, P.airport!], PEAK);
    expect(pk.durationMinutes).toBe(30);
    expect(pk.fallbackReason).toMatch(/peak assumption/);
  });
  it("OSRM errors, bad payloads, timeouts and the circuit breaker yield UNAVAILABLE, never invented numbers", async () => {
    const bad = new OsrmRouting("http://x", { fetchImpl: (async () => new Response(JSON.stringify({ code: "NoRoute", message: "Impossible route" }))) as typeof fetch, breakerThreshold: 2 });
    expect(await bad.route([P.downtown!, P.south!])).toMatchObject({ distanceMiles: null, distanceQuality: "UNAVAILABLE", providerStatus: "error" });
    expect((await bad.route([P.downtown!, P.south!])).fallbackReason).toMatch(/NoRoute/);
    expect((await bad.route([P.downtown!, P.south!])).providerStatus).toBe("circuit_open");
    const neg = new OsrmRouting("http://x", { fetchImpl: osrmOk(-5, 10) as unknown as typeof fetch });
    expect((await neg.route([P.downtown!, P.south!])).distanceQuality).toBe("UNAVAILABLE");
    const slow = new OsrmRouting("http://x", { timeoutMs: 20, fetchImpl: ((_u: string, init?: RequestInit) => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as typeof fetch });
    expect((await slow.route([P.downtown!, P.south!])).providerStatus).toBe("timeout");
  });
  it("B60: a point far from the road network is not a road measurement (OSRM snaps anyway)", async () => {
    // shape observed from the real engine: a point 149 km from any road still answered code "Ok"
    const far = new OsrmRouting("http://x", { fetchImpl: osrmOk(11122.6, 1602, [0, 149051.34]) as unknown as typeof fetch });
    const r = await far.route([P.downtown!, P.south!], OFF);
    expect(r).toMatchObject({ distanceMiles: null, distanceQuality: "UNAVAILABLE", maxSnapMeters: 149051 });
    expect(r.fallbackReason).toMatch(/149051 m from the road network/);
    const near = new OsrmRouting("http://x", { fetchImpl: osrmOk(16093.44, 1200, [12, 240]) as unknown as typeof fetch });
    expect((await near.route([P.downtown!, P.south!], OFF))).toMatchObject({ distanceQuality: "ROAD_NETWORK_LOCAL", maxSnapMeters: 240 });
    const strict = new OsrmRouting("http://x", { maxSnapMeters: 100, fetchImpl: osrmOk(16093.44, 1200, [12, 240]) as unknown as typeof fetch });
    expect((await strict.route([P.downtown!, P.south!], OFF)).distanceQuality).toBe("UNAVAILABLE");
    const noSnaps = new OsrmRouting("http://x", { fetchImpl: (async () => new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 10, duration: 10 }] }))) as typeof fetch });
    expect((await noSnaps.route([P.downtown!, P.south!], OFF)).fallbackReason).toMatch(/no snap distances/);
    const fb = await new FallbackRouting(far, new ApproximateRouting()).route([P.downtown!, P.south!], OFF);
    expect(fb.distanceQuality).toBe("APPROXIMATE");
    expect(fb.fallbackReason).toMatch(/from the road network.*used approximate/);
  });
  it("fallback keeps the approximate figure but discloses why the road network was not used", async () => {
    const down = new OsrmRouting("http://x", { fetchImpl: (async () => new Response("", { status: 503 })) as typeof fetch });
    const r = await new FallbackRouting(down, new ApproximateRouting()).route([P.downtown!, P.medical_center!], OFF);
    expect(r.distanceQuality).toBe("APPROXIMATE");
    expect(r.providerStatus).toBe("error");
    expect(r.fallbackReason).toMatch(/HTTP 503.*used approximate/);
  });
  it("env: no OSRM_URL means approximate only (no silent upgrade)", async () => {
    expect(routingFromEnv({}).id).toMatch(/^approximate/);
    expect(routingFromEnv({ OSRM_URL: "http://osrm:5000" }).id).toMatch(/^osrm:http:\/\/osrm:5000\|approximate/);
  });
  it("Nominatim geocoder parses a hit and returns null on misses", async () => {
    const g = new NominatimGeocoder("http://nominatim.local", { fetchImpl: (async () => new Response(JSON.stringify([{ lat: "29.4260", lon: "-98.4861", display_name: "Alamo Plaza", address: { postcode: "78205-1234" } }]))) as typeof fetch });
    expect(await g.geocode("300 Alamo Plaza")).toMatchObject({ lat: 29.426, lng: -98.4861, postalCode: "78205" });
    const miss = new NominatimGeocoder("http://n", { fetchImpl: (async () => new Response("[]")) as typeof fetch });
    expect(await miss.geocode("nowhere")).toBeNull();
  });
});
