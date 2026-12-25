import { ApproximateTravel, haversineMiles, type LatLng } from "../geo";
import { buildRoute, planRoutes, type RoutableOrder, type RouteConstraints, type RoutePlan } from "../routing/optimizer";
import { courierFloorPay, courierFormulaPay, minContribution, quoteOrder, variableCosts } from "../pricing/engine";
import { PILOT_COMPENSATION, PILOT_PRICING, type CourierCompensationParams, type MerchantPricingParams, type Policy } from "../pricing/policy";
import { rng } from "./sim";

/**
 * B62 — delivery-density experiment on the REAL planner (src/domains/routing/optimizer) and pricing engine.
 * Same seed => identical demand (merchants, orders, coordinates, windows) for both policies; only planning differs.
 * Distances are APPROXIMATE (haversine x detour, no road network — L28), so empty-mile figures are modelled, not measured.
 *
 * Optimization priority (B62): hard constraints (planner feasibility: precedence, capacity, windows, detour, duration)
 * > courier eligibility (a free courier) > courier compensation (pay >= floor, always) > delivery commitments (windows)
 * > positive contribution (dispatch gate) > empty miles > density > customer experience > platform profit.
 * Every demanded order ends in exactly one bucket: served, outside the service boundary, unroutable, no courier,
 * rejected by the economic gate. Nothing is dropped silently.
 */
export const SA_ZONES: Record<string, LatLng> = {
  downtown: { lat: 29.4260, lng: -98.4861 }, medical_center: { lat: 29.5075, lng: -98.5760 }, airport: { lat: 29.5337, lng: -98.4698 },
  stone_oak: { lat: 29.6400, lng: -98.4900 }, northwest: { lat: 29.5830, lng: -98.6190 }, south: { lat: 29.3620, lng: -98.4800 },
};
const ZONE_KEYS = Object.keys(SA_ZONES);

export interface DensityExperimentConfig {
  seed: number; days: number; merchants: number; ordersPerDay: number; couriers: number;
  scheduledShare: number;                // rest are immediate (75-minute promise)
  serviceRadiusMiles: number;            // geographic boundary around Downtown
  crossCityShare: number;                // share of drop-offs 12-18 mi away
  pricing?: Policy<MerchantPricingParams>; compensation?: Policy<CourierCompensationParams>;
}
export const DENSITY_EXPERIMENT_DEFAULT: DensityExperimentConfig = {
  seed: 7, days: 5, merchants: 8, ordersPerDay: 40, couriers: 5, scheduledShare: 0.65, serviceRadiusMiles: 14, crossCityShare: 0.08,
};

export interface PolicyLevers { consolidate: boolean; chainBackhaul: boolean; positionByDemand: boolean; repriceImmediateSingles: boolean }
export const BEFORE: PolicyLevers = { consolidate: false, chainBackhaul: false, positionByDemand: false, repriceImmediateSingles: true };
export const AFTER: PolicyLevers = { consolidate: true, chainBackhaul: true, positionByDemand: true, repriceImmediateSingles: true };

const CONSTRAINTS = (start: Date, consolidate: boolean): RouteConstraints => ({
  start, capacityParcels: 8, maxWeightGrams: 40000, maxStops: consolidate ? 12 : 2, maxDetourFactor: 1.6, serviceMinutes: 6, maxRouteMinutes: 180,
});

interface Order extends RoutableOrder { day: number; immediate: boolean; slot: string; zone: string }
interface Demand { orders: Order[]; outsideBoundary: Order[]; merchantZone: Record<string, string> }

/** Deterministic demand: depends only on the config (seed), never on the policy. */
export function generateDemand(cfg: DensityExperimentConfig): Demand {
  const r = rng(cfg.seed);
  const jitter = (p: LatLng, miles: number): LatLng => {
    const d = miles * Math.sqrt(r()), b = r() * 2 * Math.PI;
    return { lat: p.lat + (d / 69.0) * Math.cos(b), lng: p.lng + (d / (69.0 * Math.cos((p.lat * Math.PI) / 180))) * Math.sin(b) };
  };
  const merchants = Array.from({ length: cfg.merchants }, (_, i) => {
    const zone = i < 2 ? "downtown" : ZONE_KEYS[i % ZONE_KEYS.length]!;
    return { id: `m${i + 1}`, zone, at: jitter(SA_ZONES[zone]!, 1) };
  });
  const weights = merchants.map((_, i) => 1 / (i + 1));                          // Zipf: a few merchants dominate
  const pick = () => { let x = r() * weights.reduce((a, b) => a + b, 0); for (let i = 0; i < weights.length; i++) { x -= weights[i]!; if (x <= 0) return merchants[i]!; } return merchants.at(-1)!; };
  const orders: Order[] = [], outside: Order[] = [];
  const base = Date.UTC(2027, 0, 4, 15, 0);                                       // Mon 2027-01-04 09:00 CST
  for (let d = 0; d < cfg.days; d++) {
    for (let i = 0; i < cfg.ordersPerDay; i++) {
      const m = pick();
      const cross = r() < cfg.crossCityShare;
      const dist = cross ? 12 + r() * 6 : 1 + r() * 6, bearing = r() * 2 * Math.PI;
      const drop = { lat: m.at.lat + (dist / 69.0) * Math.cos(bearing), lng: m.at.lng + (dist / (69.0 * Math.cos((m.at.lat * Math.PI) / 180))) * Math.sin(bearing) };
      const immediate = r() >= cfg.scheduledShare;
      const dayStart = base + d * 86400000;
      let windowStart: Date, windowEnd: Date, slot: string;
      if (immediate) {
        const ready = dayStart + Math.floor(r() * 16) * 30 * 60000;              // 09:00-16:30 every 30 min
        windowStart = new Date(ready); windowEnd = new Date(ready + 75 * 60000); slot = `imm:${new Date(ready).toISOString().slice(11, 16)}`;
      } else {
        const am = r() < 0.5;
        windowStart = new Date(dayStart + (am ? 60 : 300) * 60000); windowEnd = new Date(windowStart.getTime() + 120 * 60000); slot = am ? "sched:am" : "sched:pm";
      }
      const o: Order = { id: `d${d + 1}-o${String(i + 1).padStart(3, "0")}`, merchantId: m.id, pickup: m.at, dropoff: drop, windowStart, windowEnd,
        packages: 1, weightGrams: 2000, revenueCents: 0, day: d, immediate, slot, zone: m.zone };
      (haversineMiles(SA_ZONES.downtown!, drop) > cfg.serviceRadiusMiles ? outside : orders).push(o);
    }
  }
  return { orders, outsideBoundary: outside, merchantZone: Object.fromEntries(merchants.map((m) => [m.id, m.zone])) };
}

export interface RouteResult {
  day: number; orders: string[]; deadheadMiles: number; loadedMiles: number; emptyInRouteMiles: number; engagedMinutes: number;
  payCents: number; floorPayCents: number; revenueCents: number; variableCents: number; contributionCents: number; repriced: boolean; netPerEngagedHourCents: number;
}
export interface PolicyResult {
  levers: PolicyLevers;
  demand: { demanded: number; served: number; outsideBoundary: number; unroutable: number; noCourier: number; rejectedEconomics: number; deferred: number; repriced: number; repairs: number };
  modelled: { deferral: false; liveTraffic: false; roadNetwork: false };
  deliveriesPerEngagedHour: number; emptyMileShare: number; emptyMileShareLabel: "modelled (APPROXIMATE distances)";
  routeContributionCents: number; contributionPerServedOrderCents: number; contributionPerDemandedOrderCents: number;
  serviceReliability: number; minSlackMinutes: number | null;
  courier: { totalPayCents: number; meanNetPerEngagedHourCents: number; minNetPerEngagedHourCents: number; minPayOverFloorCents: number };
  merchantConcentration: { topMerchantShare: number; hhi: number };
  routes: number; totalMiles: number; emptyMiles: number;
  emptyBreakdown: { deadheadToFirstPickup: number; betweenStopsUnloaded: number; endOfDayReturn: number };
}

/** Leg-by-leg: a leg driven while carrying nothing is empty (dropoff -> next pickup). */
function emptyInRoute(plan: RoutePlan): number {
  let load = 0, empty = 0;
  for (const [i, s] of plan.stops.entries()) {
    if (i > 0 && load === 0) empty += s.legMiles;
    load += s.kind === "pickup" ? 1 : -1;
  }
  return Math.round(empty * 100) / 100;
}

export function runPolicy(cfg: DensityExperimentConfig, demand: Demand, lv: PolicyLevers): PolicyResult {
  const pricing = cfg.pricing ?? PILOT_PRICING, comp = cfg.compensation ?? PILOT_COMPENSATION, c = comp.params, p = pricing.params;
  const travel = new ApproximateTravel(p.detour_factor_bps, p.avg_speed_mph);
  const price = new Map(demand.orders.map((o) => [o.id, quoteOrder({ loadedMiles: travel.miles(o.pickup, o.dropoff), extraStops: 0, packageCount: 1,
    serviceLevel: o.immediate ? "standard" : "scheduled", distanceSource: "approximate" }, pricing, comp).price_cents]));
  // courier homes: naive = all Downtown; positioned = spread over zones by merchant demand (known recurring geography)
  const zoneShare = ZONE_KEYS.map((z) => demand.orders.filter((o) => o.zone === z).length);
  const homes: LatLng[] = Array.from({ length: cfg.couriers }, (_, i) => {
    if (!lv.positionByDemand) return SA_ZONES.downtown!;
    const order = ZONE_KEYS.map((z, k) => ({ z, n: zoneShare[k]! })).sort((a, b) => b.n - a.n || a.z.localeCompare(b.z));
    return SA_ZONES[order[i % order.length]!.z]!;
  });
  const routes: RouteResult[] = [];
  let unroutable = 0, noCourier = 0, rejected = 0, repricedN = 0, repairs = 0, minSlack: number | null = null;
  const served: Order[] = [];
  let ret = 0;                                                                    // end-of-day return home: empty, unpaid
  for (let d = 0; d < cfg.days; d++) {
    const today = demand.orders.filter((o) => o.day === d);
    const couriers = homes.map((h) => ({ home: h, at: h, freeAt: Date.UTC(2027, 0, 4 + d, 14, 30), used: false }));
    // the queue below re-sorts nothing: a repaired route keeps its place, a dropped order is offered after the planned routes
    const slots = [...new Set(today.map((o) => o.slot))].sort();
    const plans: { plan: RoutePlan; members: Order[] }[] = [];
    for (const slot of slots) {
      const group = today.filter((o) => o.slot === slot);
      const start = new Date(Math.min(...group.map((o) => o.windowStart!.getTime())) - 30 * 60000);
      const cons = CONSTRAINTS(start, lv.consolidate);
      if (lv.consolidate) {
        const { routes: rs, unroutable: u } = planRoutes(group, cons, travel, 200);
        unroutable += u.length;
        for (const r of rs) plans.push({ plan: r.plan, members: r.plan.orderIds.map((id) => group.find((o) => o.id === id)!) });
      } else {
        for (const o of group) {
          const b = buildRoute([o], cons, travel);
          if (!b.plan.feasible || b.unassigned.length) { unroutable++; continue; }
          plans.push({ plan: b.plan, members: [o] });
        }
      }
    }
    plans.sort((a, b) => a.plan.stops[0]!.eta.getTime() - b.plan.stops[0]!.eta.getTime() || a.members[0]!.id.localeCompare(b.members[0]!.id));
    const vcost = c.default_vehicle_cost_cents_per_mile;
    /** Courier choice (eligibility first: reachable by the planned first pickup + 30 min). Couriers are always where
     *  their last route ended; the lever is only HOW one is chosen: first free (before) vs least deadhead (backhaul). */
    const chooseCourier = (plan: RoutePlan, members: Order[]) => {
      const first = members.find((m) => m.id === plan.stops[0]!.orderId)!.pickup, startAt = plan.stops[0]!.eta.getTime();
      const cand = couriers.map((k, i) => ({ i, k, dh: travel.miles(k.at, first), dhMin: travel.minutes(k.at, first) }))
        .filter((x) => x.k.freeAt + x.dhMin * 60000 <= startAt + 30 * 60000)
        .sort((x, y) => lv.chainBackhaul ? x.dh - y.dh || x.i - y.i : x.k.freeAt - y.k.freeAt || x.i - y.i);
      return cand[0] ?? null;
    };
    const economics = (plan: RoutePlan, members: Order[], dh: number, dhMin: number) => {
      const engaged = Math.ceil(dhMin + plan.estMinutes), paidMiles = dh + plan.loadedMiles;
      const floor = courierFloorPay(paidMiles, engaged, vcost, c);
      const pay = Math.max(floor, courierFormulaPay(paidMiles, engaged, Math.max(0, 2 * members.length - 2), c));
      let prices = members.map((m) => price.get(m.id)!), repriced = false;
      const net = (ps: number[]) => ps.reduce((t, x) => t + x, 0) - pay - ps.reduce((t, x) => t + variableCosts(x, p).total, 0);
      const ok = (ps: number[]) => net(ps) >= minContribution(ps.reduce((t, x) => t + x, 0), c);
      if (!ok(prices) && lv.repriceImmediateSingles && members.length === 1 && members[0]!.immediate) {
        for (let x = prices[0]! + 25; x <= Math.floor(prices[0]! * 1.5); x += 25) if (ok([x])) { prices = [x]; repriced = true; break; }
      }
      return { pass: ok(prices), engaged, paidMiles, floor, pay, prices, repriced };
    };
    const commit = (plan: RoutePlan, members: Order[], ch: NonNullable<ReturnType<typeof chooseCourier>>, e: ReturnType<typeof economics>) => {
      const revenue = e.prices.reduce((t, x) => t + x, 0), variable = e.prices.reduce((t, x) => t + variableCosts(x, p).total, 0);
      const last = plan.stops.at(-1)!;
      ch.k.at = last.at; ch.k.freeAt = last.eta.getTime(); ch.k.used = true;
      if (e.repriced) repricedN++;
      routes.push({ day: d, orders: members.map((m) => m.id), deadheadMiles: Math.round(ch.dh * 100) / 100, loadedMiles: plan.loadedMiles, emptyInRouteMiles: emptyInRoute(plan),
        engagedMinutes: e.engaged, payCents: e.pay, floorPayCents: e.floor, revenueCents: revenue, variableCents: variable, contributionCents: revenue - e.pay - variable,
        repriced: e.repriced, netPerEngagedHourCents: Math.round(((e.pay - e.paidMiles * vcost) / e.engaged) * 60) });
      if (plan.minSlackMinutes !== null) minSlack = minSlack === null ? plan.minSlackMinutes : Math.min(minSlack, plan.minSlackMinutes);
      served.push(...members);
    };
    const queue = [...plans];
    while (queue.length) {
      const { plan, members } = queue.shift()!;
      const ch = chooseCourier(plan, members);
      if (!ch) { noCourier += members.length; continue; }
      const e = economics(plan, members, ch.dh, ch.dhMin);
      if (e.pass) { commit(plan, members, ch, e); continue; }
      if (members.length === 1) { rejected++; continue; }
      // repair (route insertion in reverse): drop the lowest-price member, re-plan the rest; the dropped order gets its own chance
      const drop = [...members].sort((x, y) => price.get(x.id)! - price.get(y.id)! || x.id.localeCompare(y.id))[0]!;
      const rest = members.filter((m) => m !== drop);
      const cons = CONSTRAINTS(new Date(Math.min(...rest.map((o) => o.windowStart!.getTime())) - 30 * 60000), true);
      const rebuilt = buildRoute(rest, cons, travel);
      const single = buildRoute([drop], CONSTRAINTS(new Date(drop.windowStart!.getTime() - 30 * 60000), false), travel);
      if (rebuilt.plan.feasible && !rebuilt.unassigned.length) queue.unshift({ plan: rebuilt.plan, members: rest }); else rejected += rest.length;
      if (single.plan.feasible && !single.unassigned.length) queue.push({ plan: single.plan, members: [drop] }); else unroutable++;
      repairs++;
    }
    for (const k of couriers) if (k.used) ret += travel.miles(k.at, k.home);
  }
  const sum = (f: (r: RouteResult) => number) => routes.reduce((s, r) => s + f(r), 0);
  const loaded = sum((r) => r.loadedMiles), dead = sum((r) => r.deadheadMiles), inRouteEmpty = sum((r) => r.emptyInRouteMiles);
  const totalMiles = loaded + dead + ret, emptyMiles = dead + inRouteEmpty + ret;
  const hours = sum((r) => r.engagedMinutes) / 60;
  const demanded = demand.orders.length + demand.outsideBoundary.length;
  const byMerchant = new Map<string, number>(); for (const o of served) byMerchant.set(o.merchantId, (byMerchant.get(o.merchantId) ?? 0) + 1);
  const shares = [...byMerchant.values()].map((n) => n / Math.max(served.length, 1));
  const contribution = sum((r) => r.contributionCents);
  const r2 = (x: number) => Math.round(x * 100) / 100, r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    levers: lv,
    demand: { demanded, served: served.length, outsideBoundary: demand.outsideBoundary.length, unroutable, noCourier, rejectedEconomics: rejected, deferred: 0, repriced: repricedN, repairs },
    modelled: { deferral: false, liveTraffic: false, roadNetwork: false },
    deliveriesPerEngagedHour: hours ? r2(served.length / hours) : 0,
    emptyMileShare: totalMiles ? r3(emptyMiles / totalMiles) : 0, emptyMileShareLabel: "modelled (APPROXIMATE distances)",
    routeContributionCents: contribution,
    contributionPerServedOrderCents: served.length ? Math.round(contribution / served.length) : 0,
    contributionPerDemandedOrderCents: demanded ? Math.round(contribution / demanded) : 0,
    serviceReliability: demanded ? r3(served.length / demanded) : 0, minSlackMinutes: minSlack,
    courier: { totalPayCents: sum((r) => r.payCents),
      meanNetPerEngagedHourCents: hours ? Math.round(((sum((r) => r.payCents) - (loaded + dead) * c.default_vehicle_cost_cents_per_mile) / hours)) : 0,
      minNetPerEngagedHourCents: routes.length ? Math.min(...routes.map((r) => r.netPerEngagedHourCents)) : 0,
      minPayOverFloorCents: routes.length ? Math.min(...routes.map((r) => r.payCents - r.floorPayCents)) : 0 },
    merchantConcentration: { topMerchantShare: r3(Math.max(0, ...shares)), hhi: r3(shares.reduce((s, x) => s + x * x, 0)) },
    routes: routes.length, totalMiles: r2(totalMiles), emptyMiles: r2(emptyMiles),
    emptyBreakdown: { deadheadToFirstPickup: r2(dead), betweenStopsUnloaded: r2(inRouteEmpty), endOfDayReturn: r2(ret) },
  };
}

export interface DensityComparison {
  config: Omit<DensityExperimentConfig, "pricing" | "compensation">; distanceQuality: "APPROXIMATE";
  before: PolicyResult; after: PolicyResult;
  delta: Record<string, number>;
  tradeoffs: string[];
}

/** Before/after on identical demand. Tradeoffs are reported, never hidden: less demand served is a flagged loss. */
export function compareDensity(cfg: DensityExperimentConfig = DENSITY_EXPERIMENT_DEFAULT): DensityComparison {
  const demand = generateDemand(cfg);
  const before = runPolicy(cfg, demand, BEFORE), after = runPolicy(cfg, demand, AFTER);
  const delta = {
    deliveriesPerEngagedHour: Math.round((after.deliveriesPerEngagedHour - before.deliveriesPerEngagedHour) * 100) / 100,
    emptyMileShare: Math.round((after.emptyMileShare - before.emptyMileShare) * 1000) / 1000,
    routeContributionCents: after.routeContributionCents - before.routeContributionCents,
    contributionPerDemandedOrderCents: after.contributionPerDemandedOrderCents - before.contributionPerDemandedOrderCents,
    served: after.demand.served - before.demand.served,
    rejectedEconomics: after.demand.rejectedEconomics - before.demand.rejectedEconomics,
    noCourier: after.demand.noCourier - before.demand.noCourier,
    meanNetPerEngagedHourCents: after.courier.meanNetPerEngagedHourCents - before.courier.meanNetPerEngagedHourCents,
  };
  const tradeoffs: string[] = [];
  if (after.demand.served < before.demand.served) tradeoffs.push(`after serves ${before.demand.served - after.demand.served} fewer orders`);
  if (after.courier.meanNetPerEngagedHourCents < before.courier.meanNetPerEngagedHourCents)
    tradeoffs.push(`courier net per engaged hour falls by ${before.courier.meanNetPerEngagedHourCents - after.courier.meanNetPerEngagedHourCents}¢ (still >= floor: min pay over floor ${after.courier.minPayOverFloorCents}¢)`);
  if (after.courier.totalPayCents < before.courier.totalPayCents)
    tradeoffs.push(`total courier pay falls by ${before.courier.totalPayCents - after.courier.totalPayCents}¢: fewer engaged hours for the same deliveries`);
  if ((after.minSlackMinutes ?? Infinity) < (before.minSlackMinutes ?? Infinity)) tradeoffs.push(`tighter delivery slack (min ${after.minSlackMinutes} vs ${before.minSlackMinutes} min)`);
  if (after.merchantConcentration.topMerchantShare > before.merchantConcentration.topMerchantShare + 0.005)
    tradeoffs.push(`served demand is more concentrated (top merchant ${after.merchantConcentration.topMerchantShare} vs ${before.merchantConcentration.topMerchantShare})`);
  const { pricing: _p, compensation: _c, ...config } = cfg;
  return { config, distanceQuality: "APPROXIMATE", before, after, delta, tradeoffs };
}
