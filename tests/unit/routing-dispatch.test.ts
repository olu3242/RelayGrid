import { describe, expect, it } from "vitest";
import { ApproximateTravel } from "@/domains/geo";
import { buildRoute, evaluateSequence, planRoutes, rankAlternatives, scoreAlternative, type RoutableOrder, type RouteConstraints } from "@/domains/routing/optimizer";
import { rankCouriers, type CourierCandidate, type RouteForDispatch } from "@/domains/dispatch/planner";
import { PILOT_COMPENSATION } from "@/domains/pricing/policy";

const t = new ApproximateTravel();
const start = new Date("2026-12-15T15:00:00Z");
const C: RouteConstraints = { start, capacityParcels: 10, maxWeightGrams: 50000, maxStops: 12, maxDetourFactor: 2, serviceMinutes: 5 };
const o = (id: string, pLat: number, pLng: number, dLat: number, dLng: number, extra: Partial<RoutableOrder> = {}): RoutableOrder =>
  ({ id, merchantId: "m1", pickup: { lat: pLat, lng: pLng }, dropoff: { lat: dLat, lng: dLng }, packages: 1, weightGrams: 1000, revenueCents: 1400, ...extra });

const A = o("a", 29.42, -98.49, 29.45, -98.47);
const B = o("b", 29.421, -98.491, 29.452, -98.468);
const Cc = o("c", 29.422, -98.489, 29.448, -98.472);

describe("evaluateSequence hard constraints", () => {
  const m = new Map([A, B].map((x) => [x.id, x]));
  it("rejects drop-off before pickup", () => {
    const p = evaluateSequence([{ orderId: "a", kind: "dropoff" }, { orderId: "a", kind: "pickup" }], m, C, t);
    expect(p.feasible).toBe(false);
    expect(p.violations.join()).toMatch(/precedence/);
  });
  it("rejects capacity overflow", () => {
    const p = evaluateSequence([{ orderId: "a", kind: "pickup" }, { orderId: "b", kind: "pickup" }, { orderId: "a", kind: "dropoff" }, { orderId: "b", kind: "dropoff" }], m, { ...C, capacityParcels: 1 }, t);
    expect(p.violations.join()).toMatch(/capacity exceeded/);
  });
  it("detects late windows", () => {
    const late = new Map([["a", { ...A, windowEnd: new Date(start.getTime() + 60000) }]]);
    const p = evaluateSequence([{ orderId: "a", kind: "pickup" }, { orderId: "a", kind: "dropoff" }], late, C, t);
    expect(p.feasible).toBe(false);
    expect(p.lateStops).toBe(1);
  });
  it("flags undelivered pickups", () => {
    const p = evaluateSequence([{ orderId: "a", kind: "pickup" }], m, C, t);
    expect(p.violations.join()).toMatch(/never delivered/);
  });
});

describe("buildRoute / planRoutes", () => {
  it("builds a feasible batched route with pickup before drop-off for each order", () => {
    const r = buildRoute([A, B, Cc], C, t);
    expect(r.unassigned).toEqual([]);
    expect(r.plan.feasible).toBe(true);
    for (const id of ["a", "b", "c"]) {
      const pi = r.visits.findIndex((v) => v.orderId === id && v.kind === "pickup");
      const di = r.visits.findIndex((v) => v.orderId === id && v.kind === "dropoff");
      expect(pi).toBeLessThan(di);
    }
    expect(r.plan.distanceSource).toBe("approximate");
  });
  it("is deterministic", () => expect(buildRoute([Cc, A, B], C, t).visits).toEqual(buildRoute([A, B, Cc], C, t).visits));
  it("never returns an infeasible order as assigned", () => {
    const impossible = o("z", 29.42, -98.49, 29.45, -98.47, { windowEnd: new Date(start.getTime() - 60000) });
    const r = buildRoute([A, impossible], C, t);
    expect(r.unassigned).toEqual(["z"]);
    expect(r.plan.feasible).toBe(true);
  });
  it("splits far-apart orders into separate routes", () => {
    const far = o("far", 29.6, -98.7, 29.62, -98.72);
    const { routes, unroutable } = planRoutes([A, B, far], { ...C, maxRouteMinutes: 45 }, t);
    expect(unroutable).toEqual([]);
    expect(routes.flatMap((r) => r.plan.orderIds).sort()).toEqual(["a", "b", "far"]);
    expect(routes.length).toBeGreaterThanOrEqual(2);
  });
  it("enforces the route duration cap", () => {
    const p = buildRoute([A, B, Cc], { ...C, maxRouteMinutes: 5 }, t);
    expect(p.plan.feasible).toBe(true);
    expect(p.unassigned.length).toBeGreaterThan(0);
  });
  it("ranks feasible alternatives first, then contribution", () => {
    const plan = buildRoute([A, B], C, t).plan;
    const bad = { ...plan, feasible: false };
    const alts = [scoreAlternative("bad", bad, () => 1000, 200, 32), scoreAlternative("good", plan, () => 1000, 200, 32)];
    expect(rankAlternatives(alts)[0]!.name).toBe("good");
  });
});

describe("rankCouriers (B09)", () => {
  const route: RouteForDispatch = { id: "r1", firstStop: { lat: 29.42, lng: -98.49 }, routeMiles: 8, routeMinutes: 45, revenueCents: 4200, variableCostsCents: 400, parcels: 3, weightGrams: 3000 };
  const cand = (userId: string, x: Partial<CourierCandidate> = {}): CourierCandidate => ({ userId, ineligibility: [], home: { lat: 29.43, lng: -98.49 }, serviceRadiusMiles: 10, capacityParcels: 10, maxWeightGrams: 30000, available: true, assignmentsToday: 0, ...x });
  const ranked = rankCouriers(route, [
    cand("expired-insurance", { ineligibility: ["insurance expired"] }),
    cand("busy", { assignmentsToday: 4 }),
    cand("fresh"),
    cand("small-car", { capacityParcels: 2 }),
    cand("far", { home: { lat: 29.7, lng: -98.9 } }),
  ], PILOT_COMPENSATION.params, 22);
  it("hard-filters ineligible, capacity and radius violations", () => {
    const byId = Object.fromEntries(ranked.map((r) => [r.userId, r]));
    expect(byId["expired-insurance"]!.eligible).toBe(false);
    expect(byId["small-car"]!.exclusions).toContain("vehicle capacity insufficient");
    expect(byId["far"]!.exclusions.join()).toMatch(/radius|repositioning/);
  });
  it("fairness prefers fewer assignments; pay clears floors", () => {
    expect(ranked[0]!.userId).toBe("fresh");
    expect(ranked[1]!.userId).toBe("busy");
    expect(ranked[0]!.payCents!).toBeGreaterThanOrEqual(PILOT_COMPENSATION.params.min_guaranteed_cents);
  });
  it("does not accept offer-rejection history as an input (no rejection penalty)", () => {
    const withHistory = { ...cand("x"), rejectedOffers: 50 } as CourierCandidate;
    const [a] = rankCouriers(route, [cand("x")], PILOT_COMPENSATION.params, 22);
    const [b] = rankCouriers(route, [withHistory], PILOT_COMPENSATION.params, 22);
    expect(b!.score).toBe(a!.score);
  });
});
