import { approxRoadMiles, type LatLng } from "@/domains/geo";

/**
 * B23 routing / geocoding adapters. Quality classes (never upgraded without evidence):
 *  PROVIDER_VERIFIED  commercial provider with live traffic (none configured in this pilot)
 *  ROAD_NETWORK_LOCAL distance computed on a road network by a self-hosted engine (OSRM over OSM data)
 *  APPROXIMATE        great-circle x detour factor; speed from a time-of-day profile
 *  SIMULATED          synthetic values for rehearsals
 *  UNAVAILABLE        no estimate could be produced
 */
export type RouteQuality = "PROVIDER_VERIFIED" | "ROAD_NETWORK_LOCAL" | "APPROXIMATE" | "SIMULATED" | "UNAVAILABLE";

export interface RouteEstimate {
  distanceMiles: number | null;
  durationMinutes: number | null;
  source: string; // adapter id, e.g. "osrm:http://osrm.internal:5000" or "approximate:haversine-x1.30"
  computedAt: string;
  distanceQuality: RouteQuality;
  durationQuality: RouteQuality;
  providerStatus: "ok" | "disabled" | "error" | "timeout" | "circuit_open" | "not_configured";
  uncertaintyPct: number; // +/- expected error band of the distance figure
  fallbackReason?: string;
  period: "peak" | "off_peak";
  /** Road-network adapters: the largest distance (m) any input point had to move to reach the network. */
  maxSnapMeters?: number;
}

export interface RoutingProvider { readonly id: string; route(points: LatLng[], departAt?: Date): Promise<RouteEstimate> }

/** San Antonio peak periods (weekday 07:00-09:00, 16:00-18:30 America/Chicago). Assumption, not measured traffic. */
export function trafficPeriod(at: Date): "peak" | "off_peak" {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "numeric", weekday: "short", hour12: false }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const mins = Number(get("hour")) % 24 * 60 + Number(get("minute"));
  const weekday = !["Sat", "Sun"].includes(get("weekday"));
  return weekday && ((mins >= 420 && mins < 540) || (mins >= 960 && mins < 1110)) ? "peak" : "off_peak";
}

export const SPEED_PROFILE_MPH = { off_peak: 24, peak: 16 } as const; // labelled assumption

export class ApproximateRouting implements RoutingProvider {
  readonly id: string;
  constructor(private detourBps = 13000) { this.id = `approximate:haversine-x${(detourBps / 10000).toFixed(2)}`; }
  async route(points: LatLng[], departAt = new Date()): Promise<RouteEstimate> {
    const period = trafficPeriod(departAt);
    if (points.length < 2) return unavailable(this.id, "fewer than two points", period);
    let miles = 0;
    for (let i = 1; i < points.length; i++) miles += approxRoadMiles(points[i - 1]!, points[i]!, this.detourBps);
    miles = Math.round(miles * 100) / 100;
    return { distanceMiles: miles, durationMinutes: Math.ceil((miles / SPEED_PROFILE_MPH[period]) * 60), source: this.id, computedAt: new Date().toISOString(),
      distanceQuality: "APPROXIMATE", durationQuality: "APPROXIMATE", providerStatus: "ok", uncertaintyPct: 25, period };
  }
}

const unavailable = (source: string, reason: string, period: "peak" | "off_peak", status: RouteEstimate["providerStatus"] = "error"): RouteEstimate => ({
  distanceMiles: null, durationMinutes: null, source, computedAt: new Date().toISOString(), distanceQuality: "UNAVAILABLE", durationQuality: "UNAVAILABLE",
  providerStatus: status, uncertaintyPct: 100, fallbackReason: reason, period });

type Fetch = typeof fetch;

/**
 * OSRM adapter (self-hostable, OSM data, no per-request fees). OSRM durations are free-flow (no live traffic), so duration
 * quality stays APPROXIMATE; at peak a congestion multiplier from the speed profile is applied and disclosed.
 */
export class OsrmRouting implements RoutingProvider {
  readonly id: string;
  private failures = 0; private openUntil = 0;
  constructor(private baseUrl: string, private opts: { timeoutMs?: number; fetchImpl?: Fetch; breakerThreshold?: number; breakerMs?: number; maxSnapMeters?: number } = {}) {
    this.id = `osrm:${baseUrl.replace(/\/+$/, "")}`;
  }
  async route(points: LatLng[], departAt = new Date()): Promise<RouteEstimate> {
    const period = trafficPeriod(departAt);
    if (points.length < 2) return unavailable(this.id, "fewer than two points", period);
    if (Date.now() < this.openUntil) return unavailable(this.id, "circuit open after repeated failures", period, "circuit_open");
    const coords = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
    const url = `${this.baseUrl.replace(/\/+$/, "")}/route/v1/driving/${coords}?overview=false&alternatives=false&steps=false`;
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 2500);
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(url, { signal: ctl.signal, headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { code?: string; routes?: { distance: number; duration: number }[]; waypoints?: { distance?: number }[]; message?: string };
      if (body.code !== "Ok" || !body.routes?.length) throw new Error(`OSRM ${body.code ?? "error"}${body.message ? `: ${body.message}` : ""}`);
      const r = body.routes[0]!;
      if (!(r.distance >= 0) || !(r.duration >= 0)) throw new Error("OSRM returned invalid distance/duration");
      this.failures = 0;
      // B60: OSRM snaps every point to the nearest road, however far. A point off the loaded network (outside the
      // extract, or a bad geocode) still returns "Ok" with a confident distance, so a far snap is not a road measurement.
      const snaps = (body.waypoints ?? []).map((w) => w.distance ?? Number.NaN);
      const maxSnap = Math.max(...snaps);
      const limit = this.opts.maxSnapMeters ?? 250;
      if (snaps.length !== points.length || !(maxSnap >= 0)) return unavailable(this.id, "OSRM response has no snap distances", period);
      if (maxSnap > limit) return { ...unavailable(this.id, `a point is ${Math.round(maxSnap)} m from the road network (limit ${limit} m)`, period), maxSnapMeters: Math.round(maxSnap) };
      const freeFlow = r.duration / 60;
      const congestion = period === "peak" ? SPEED_PROFILE_MPH.off_peak / SPEED_PROFILE_MPH.peak : 1;
      return { distanceMiles: Math.round((r.distance / 1609.344) * 100) / 100, durationMinutes: Math.ceil(freeFlow * congestion), source: this.id,
        computedAt: new Date().toISOString(), distanceQuality: "ROAD_NETWORK_LOCAL", durationQuality: "APPROXIMATE", providerStatus: "ok",
        uncertaintyPct: 5, period, maxSnapMeters: Math.round(maxSnap), ...(congestion !== 1 ? { fallbackReason: `free-flow duration x${congestion.toFixed(2)} peak assumption (no live traffic)` } : {}) };
    } catch (e) {
      if (++this.failures >= (this.opts.breakerThreshold ?? 3)) this.openUntil = Date.now() + (this.opts.breakerMs ?? 60_000);
      const timedOut = (e as Error).name === "AbortError";
      return unavailable(this.id, timedOut ? "timeout" : (e as Error).message, period, timedOut ? "timeout" : "error");
    } finally { clearTimeout(timer); }
  }
}

/** Primary with labelled fallback: never silently presents an approximate figure as a road-network one. */
export class FallbackRouting implements RoutingProvider {
  readonly id: string;
  constructor(private primary: RoutingProvider, private fallback: RoutingProvider) { this.id = `${primary.id}|${fallback.id}`; }
  async route(points: LatLng[], departAt?: Date): Promise<RouteEstimate> {
    const p = await this.primary.route(points, departAt);
    if (p.distanceQuality !== "UNAVAILABLE") return p;
    const f = await this.fallback.route(points, departAt);
    return { ...f, providerStatus: p.providerStatus, fallbackReason: `${p.source} ${p.providerStatus}: ${p.fallbackReason ?? "unavailable"}; used ${f.source}` };
  }
}

export function routingFromEnv(env: Record<string, string | undefined> = process.env, detourBps = 13000, fetchImpl?: Fetch): RoutingProvider {
  const approx = new ApproximateRouting(detourBps);
  if (!env.OSRM_URL) return approx;
  return new FallbackRouting(new OsrmRouting(env.OSRM_URL, { fetchImpl, timeoutMs: Number(env.OSRM_TIMEOUT_MS ?? 2500), maxSnapMeters: Number(env.OSRM_MAX_SNAP_METERS ?? 250) }), approx);
}

// ------------------------------------------------------------------------------------------------ geocoding
export interface GeocodeResult { lat: number; lng: number; postalCode: string | null; quality: RouteQuality; source: string; displayName: string | null }
export interface Geocoder { readonly id: string; geocode(address: string): Promise<GeocodeResult | null> }

/** Nominatim-compatible adapter (self-hostable). Results inside the service bounding box only. */
export class NominatimGeocoder implements Geocoder {
  readonly id: string;
  constructor(private baseUrl: string, private opts: { fetchImpl?: Fetch; timeoutMs?: number; userAgent?: string } = {}) { this.id = `nominatim:${baseUrl.replace(/\/+$/, "")}`; }
  async geocode(address: string): Promise<GeocodeResult | null> {
    const url = `${this.baseUrl.replace(/\/+$/, "")}/search?format=jsonv2&addressdetails=1&limit=1&countrycodes=us&viewbox=-98.81,29.73,-98.22,29.21&bounded=1&q=${encodeURIComponent(address)}`;
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 2500);
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(url, { signal: ctl.signal, headers: { accept: "application/json", "user-agent": this.opts.userAgent ?? "relaygrid-pilot/0.1" } });
      if (!res.ok) return null;
      const [hit] = (await res.json()) as { lat: string; lon: string; display_name?: string; address?: { postcode?: string } }[];
      if (!hit) return null;
      return { lat: Number(hit.lat), lng: Number(hit.lon), postalCode: hit.address?.postcode?.slice(0, 5) ?? null, quality: "ROAD_NETWORK_LOCAL", source: this.id, displayName: hit.display_name ?? null };
    } catch { return null; } finally { clearTimeout(timer); }
  }
}

/** US Census Bureau geocoder: free, no key, US street addresses. Positions are interpolated along the street. */
export class CensusGeocoder implements Geocoder {
  readonly id = "us-census";
  constructor(private opts: { fetchImpl?: Fetch; timeoutMs?: number } = {}) {}
  async geocode(address: string): Promise<GeocodeResult | null> {
    const url = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000), headers: { accept: "application/json" } });
      if (!res.ok) return null;
      const hit = ((await res.json()) as { result?: { addressMatches?: { coordinates: { x: number; y: number }; matchedAddress?: string; addressComponents?: { zip?: string } }[] } }).result?.addressMatches?.[0];
      if (!hit) return null;
      return { lat: Number(hit.coordinates.y), lng: Number(hit.coordinates.x), postalCode: hit.addressComponents?.zip?.slice(0, 5) ?? null, quality: "APPROXIMATE", source: this.id, displayName: hit.matchedAddress ?? null };
    } catch { return null; }
  }
}

/** Off unless chosen: a lookup sends pickup and recipient street addresses to the named service. */
export function geocoderFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl?: Fetch): Geocoder | null {
  switch (env.GEOCODER || "off") {
    case "off": return null;
    case "census": return new CensusGeocoder({ fetchImpl });
    case "nominatim":
      if (!env.GEOCODER_URL) throw new Error("GEOCODER=nominatim requires GEOCODER_URL");
      return new NominatimGeocoder(env.GEOCODER_URL, { fetchImpl });
    default: throw new Error("GEOCODER must be off, census or nominatim");
  }
}

/**
 * "Directions" on a courier's stop. Off by default: tapping it hands the stop's address to that company's maps app, which is the
 * operator's decision. Couriers can always copy the address instead.
 */
export function directionsLink(address: string, zip: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const to = encodeURIComponent([address, zip].filter(Boolean).join(", "));
  switch (env.DIRECTIONS || "off") {
    case "off": return null;
    case "google": return `https://www.google.com/maps/dir/?api=1&destination=${to}`;
    case "apple": return `https://maps.apple.com/?daddr=${to}`;
    default: throw new Error("DIRECTIONS must be off, google or apple");
  }
}

/** San Antonio test geography (approximate landmark coordinates for test fixtures; not surveyed points). */
export const SA_TEST_POINTS: Record<string, LatLng> = {
  downtown: { lat: 29.4260, lng: -98.4861 }, medical_center: { lat: 29.5075, lng: -98.5760 }, airport: { lat: 29.5337, lng: -98.4698 },
  stone_oak: { lat: 29.6400, lng: -98.4900 }, northwest: { lat: 29.5830, lng: -98.6190 }, south: { lat: 29.3620, lng: -98.4800 },
};
