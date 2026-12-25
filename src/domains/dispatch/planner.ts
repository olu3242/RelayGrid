import type { CourierCompensationParams } from "../pricing/policy";
import { evaluateOffer, minimumViableOfferPay } from "../pricing/engine";
import type { LatLng } from "../geo";
import { approxRoadMiles } from "../geo";

/**
 * B09 courier ranking. Hard filters first (eligibility, capacity, radius, availability, floors); then an explainable score.
 * Offer rejections are deliberately NOT an input: couriers are never penalized for declining work.
 */
export interface CourierCandidate {
  userId: string;
  name?: string;
  ineligibility: string[]; // from app_private.courier_ineligibility
  home?: LatLng | null;
  serviceRadiusMiles: number;
  capacityParcels: number;
  maxWeightGrams: number;
  vehicleCostCentsPerMile?: number | null;
  available: boolean; // availability window covers the route
  assignmentsToday: number; // fairness: spread work
  isFounder?: boolean;
}

export interface RouteForDispatch {
  id: string;
  firstStop: LatLng;
  routeMiles: number;
  routeMinutes: number;
  revenueCents: number;
  variableCostsCents: number;
  parcels: number;
  weightGrams: number;
  /** B74: return travel is charged from the last stop back to the courier's base. */
  lastStop?: LatLng;
  pickups?: number;
}

export interface RankedCourier {
  userId: string;
  eligible: boolean;
  exclusions: string[];
  payCents: number | null;
  score: number;
  explanation: string[];
  metrics?: Record<string, number | boolean>;
}

export function rankCouriers(route: RouteForDispatch, couriers: CourierCandidate[], comp: CourierCompensationParams, avgSpeedMph: number, detourBps = 13000): RankedCourier[] {
  const ranked = couriers.map((c): RankedCourier => {
    const exclusions = [...c.ineligibility];
    const pickupMiles = c.home ? approxRoadMiles(c.home, route.firstStop, detourBps) : null;
    if (!c.available) exclusions.push("not available for this window");
    if (route.parcels > c.capacityParcels || route.weightGrams > c.maxWeightGrams) exclusions.push("vehicle capacity insufficient");
    if (pickupMiles !== null && pickupMiles > c.serviceRadiusMiles) exclusions.push(`outside service radius (${pickupMiles} mi)`);
    const base = { routeMiles: route.routeMiles, pickupMiles, routeMinutes: route.routeMinutes, revenueCents: route.revenueCents,
      variableCostsCents: route.variableCostsCents, vehicleCostCentsPerMile: c.vehicleCostCentsPerMile, avgSpeedMph,
      parcels: route.parcels, capacityParcels: c.capacityParcels, weightGrams: route.weightGrams, maxWeightGrams: c.maxWeightGrams,
      returnMiles: c.home && route.lastStop ? approxRoadMiles(route.lastStop, c.home, detourBps) : null, pickups: route.pickups };
    const pay = minimumViableOfferPay(base, comp);
    const ev = evaluateOffer({ ...base, payCents: pay }, comp);
    for (const r of ev.reasons) exclusions.push(r);
    const explanation: string[] = [];
    let score = 0;
    if (exclusions.length === 0) {
      const pm = pickupMiles ?? comp.max_unpaid_repositioning_miles;
      score += 40 * (1 - Math.min(pm, 10) / 10); explanation.push(`pickup ${pm} mi${pickupMiles === null ? " (position unknown, assumed)" : ""}`);
      score += 30 * Math.min(1, ev.metrics.route_contribution_cents as number / Math.max(1, route.revenueCents)); explanation.push(`contribution ${ev.metrics.route_contribution_cents}c`);
      score += 20 * (1 / (1 + c.assignmentsToday)); explanation.push(`${c.assignmentsToday} assignment(s) today (fairness)`);
      score += 10 * Math.min(1, (ev.metrics.est_net_hourly_cents as number) / 4000); explanation.push(`courier est. net ${ev.metrics.est_net_hourly_cents}c/h`);
    }
    return { userId: c.userId, eligible: exclusions.length === 0, exclusions, payCents: exclusions.length ? null : pay, score: Math.round(score * 100) / 100, explanation, metrics: ev.metrics };
  });
  return ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score || a.userId.localeCompare(b.userId));
}
