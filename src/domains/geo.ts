export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_MILES = 3958.7613;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineMiles(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(h));
}

/** Mirrors app_private.road_miles: haversine x detour factor, rounded to 3 decimals per leg. */
export function approxRoadMiles(a: LatLng, b: LatLng, detourBps = 13000): number {
  return Math.round(haversineMiles(a, b) * (detourBps / 10000) * 1000) / 1000;
}

export type DistanceSource = "approximate" | "simulated" | "provider";

/** Interchangeable travel provider. Provider-verified adapters must report source = "provider". */
export interface TravelProvider {
  readonly source: DistanceSource;
  miles(a: LatLng, b: LatLng): number;
  minutes(a: LatLng, b: LatLng): number;
}

export class ApproximateTravel implements TravelProvider {
  readonly source = "approximate" as const;
  constructor(
    private detourBps = 13000,
    private avgMph = 22,
  ) {}
  miles(a: LatLng, b: LatLng) {
    return approxRoadMiles(a, b, this.detourBps);
  }
  minutes(a: LatLng, b: LatLng) {
    return (this.miles(a, b) / this.avgMph) * 60;
  }
}

/** G19: if the primary provider fails, fall back to the approximate model and label the downgrade. */
export class FallbackTravel implements TravelProvider {
  source: DistanceSource;
  degraded = false;
  constructor(
    private primary: TravelProvider | null,
    private fallback: TravelProvider,
  ) {
    this.source = primary?.source ?? fallback.source;
  }
  private use<T>(f: (p: TravelProvider) => T): T {
    if (this.primary) {
      try {
        return f(this.primary);
      } catch {
        this.primary = null;
        this.degraded = true;
        this.source = this.fallback.source;
      }
    }
    return f(this.fallback);
  }
  miles(a: LatLng, b: LatLng) {
    return this.use((p) => p.miles(a, b));
  }
  minutes(a: LatLng, b: LatLng) {
    return this.use((p) => p.minutes(a, b));
  }
}
