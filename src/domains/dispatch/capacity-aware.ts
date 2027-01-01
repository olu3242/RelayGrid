import type { LatLng, TravelProvider } from "../geo";
import { bestInsertion, buildRoute, evaluateSequence, type RoutableOrder, type RouteConstraints, type RoutePlan, type Visit } from "../routing/optimizer";

/**
 * B73 (closes L32): capacity-aware, incremental dispatch planning.
 *
 * The wave planner builds routes for all ready demand and only then looks for couriers, so routes wait for capacity and an
 * unaccepted route is released to the next wave. This planner starts from capacity instead:
 *  - couriers are planned in order of predicted free time (end of their current route, or now), from where they will be
 *    (the last stop of that route: backhaul), within a rolling dispatch window;
 *  - at most one new route per free courier per run, reserved for that courier, so no route is created that nobody can
 *    accept, and two runs cannot hand the same courier two routes (the database enforces the reservation as well);
 *  - before a new route is opened, compatible orders are inserted into routes that have not started (existing-route insertion);
 *  - seeds are the most urgent orders reachable by the courier; aging orders seed first (starvation prevention) and are
 *    reported for escalation once they pass the aging threshold;
 *  - merchant readiness: pickups wait for `readyAt`, bounded by `maxWaitMinutes`; detour, capacity, windows, route length and
 *    shift end are hard constraints of the shared optimizer (precedence, capacity, windows, detour).
 * Every order ends in exactly one bucket: planned into a new route, inserted into an open route, or carried with a reason.
 * Pay is not decided here: the caller applies the compensation floors and the dispatch economics gate unchanged.
 */
export interface CourierState {
  id: string;
  at: LatLng;                 // predicted position at freeAt (last stop of the current route, or home)
  freeAt: Date;               // predicted free time (now if idle)
  shiftEnd: Date;             // end of published availability
  capacityParcels: number;
  maxWeightGrams: number;
  reserved?: boolean;         // holds an unexpired reservation already
}
export interface PendingOrder extends RoutableOrder { readyAt: Date; createdAt: Date; kind?: "delivery" | "return"; late?: boolean }   // late: on the "may be late" list (B117)
export interface OpenRoute {
  id: string; start: Date; startAt: LatLng | null; visits: Visit[]; orders: RoutableOrder[];
  capacityParcels: number; maxWeightGrams: number; endBy?: Date;
}
export interface CapacityConfig {
  now: Date;
  horizonMinutes: number;          // rolling dispatch window: orders ready and couriers free within it are planned
  maxWaitMinutes: number;          // per pickup, for merchant readiness
  maxDetourFactor: number;
  maxStops: number;
  serviceMinutes: number;
  maxRouteMinutes: number;
  maxDeadheadMiles: number;        // geographic compatibility of a courier and a seed
  compatibilityMiles: number;      // geographic compatibility of an order with a route (pickup near a stop)
  maxInsertionMinutes: number;     // a route that has not started may grow by at most this many minutes per insertion
  agingEscalateMinutes: number;    // an unplanned order older than this seeds first and is escalated
  density?: DensityConfig;         // B109: fuller routes; off unless given
  onTime?: OnTimeConfig;           // B117: orders that can still be on time go first; off unless given
}
/**
 * B109 fuller routes. Three changes, each measured in DISPATCH-BENCHMARK.md on identical demand:
 *  - a route grows from any of its stops, not only from the first order;
 *  - among the seeds, the route with the fewest courier minutes per order wins, not the first that fits;
 *  - a route with fewer than `minOrders` waits while every order in it can still arrive in its window with
 *    `slackMinutes` to spare. An order that is aging or past its window never waits, so nothing is starved.
 */
export interface DensityConfig { minOrders: number; slackMinutes: number }
export const DENSITY_DEFAULT: DensityConfig = { minOrders: 2, slackMinutes: 15 };
/**
 * B117: an order is not left standing until it is late. The caller's gate refuses a route that earns less than the minimum
 * margin, so an order waits for company that may never come. Once an order in the route has less than `riskMinutes` to
 * spare, or is already late, `viable` is told so and may accept a smaller margin. Courier pay is not affected.
 */
export interface OnTimeConfig { riskMinutes: number }
export const ON_TIME_DEFAULT: OnTimeConfig = { riskMinutes: 30 };
export const CAPACITY_DEFAULT: Omit<CapacityConfig, "now"> = {
  horizonMinutes: 60, maxWaitMinutes: 15, maxDetourFactor: 1.6, maxStops: 12, serviceMinutes: 6, maxRouteMinutes: 150,
  maxDeadheadMiles: 15, compatibilityMiles: 5, maxInsertionMinutes: 25, agingEscalateMinutes: 120,
};

export interface NewRoute { courierId: string; plan: RoutePlan; visits: Visit[]; orderIds: string[]; start: Date; explanation: string[] }
export interface Insertion { routeId: string; orderId: string; addedMinutes: number; plan: RoutePlan; visits: Visit[] }
export interface Carried { orderId: string; reason: "not_ready_in_window" | "no_free_courier" | "no_compatible_courier" | "waiting_to_combine" | "earns_too_little_for_now" }
export interface CapacityPlan {
  routes: NewRoute[]; insertions: Insertion[]; carried: Carried[]; escalations: { orderId: string; ageMinutes: number; reason: "aging" | "window_missed" }[];
  freeCouriers: number; explanation: string[];
}

const addMin = (d: Date, m: number) => new Date(d.getTime() + m * 60000);
const ageMin = (o: PendingOrder, now: Date) => (now.getTime() - o.createdAt.getTime()) / 60000;

/** `viable` is the caller's dispatch gate (compensation floors and contribution); a route it refuses is not proposed and the
 *  courier tries the next seed. The planner never sets pay itself. */
export function planCapacityAware(orders: PendingOrder[], couriers: CourierState[], open: OpenRoute[], cfg: CapacityConfig, travel: TravelProvider,
                                  viable: (plan: RoutePlan, courier: CourierState, atRisk: boolean) => boolean = () => true): CapacityPlan {
  const { now } = cfg;
  const horizonEnd = addMin(now, cfg.horizonMinutes);
  const explanation: string[] = [];
  const lostWindow = new Map<string, Date>();                          // orders already late, and when their window ended
  const aging = (o: PendingOrder) => ageMin(o, now) >= cfg.agingEscalateMinutes;
  const urgency = (o: PendingOrder) => o.windowEnd?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const byPriority = (a: PendingOrder, b: PendingOrder) =>
    Number(aging(b)) - Number(aging(a)) || urgency(a) - urgency(b) || a.readyAt.getTime() - b.readyAt.getTime() || a.id.localeCompare(b.id);
  const carried: Carried[] = [];
  const pool = new Map<string, PendingOrder>();
  const lateRecovery: string[] = [];
  for (const raw of [...orders].sort(byPriority)) {
    // effective readiness: the merchant is ready AND a direct trip would not reach the customer before the window opens
    const direct = travel.minutes(raw.pickup, raw.dropoff) + cfg.serviceMinutes;
    const eff = new Date(Math.max(raw.readyAt.getTime(), (raw.windowStart?.getTime() ?? 0) - (direct + cfg.maxWaitMinutes) * 60000));
    let o: PendingOrder = eff > raw.readyAt ? { ...raw, readyAt: eff } : raw;
    // late recovery: a window that can no longer be met is relaxed (deliver as soon as possible) and escalated, never starved
    if (o.windowEnd && now.getTime() + direct * 60000 > o.windowEnd.getTime()) { lostWindow.set(o.id, o.windowEnd); o = { ...o, windowEnd: null, windowStart: null }; lateRecovery.push(o.id); }
    if (o.readyAt > horizonEnd) carried.push({ orderId: o.id, reason: "not_ready_in_window" }); else pool.set(o.id, o);
  }
  if (lateRecovery.length) explanation.push(`${lateRecovery.length} order(s) past their window: planned for earliest delivery and escalated`);
  const base = (start: Date, startAt: LatLng | null, cap: number, w: number, endBy?: Date): RouteConstraints => ({
    start, startAt, capacityParcels: cap, maxWeightGrams: w, maxStops: cfg.maxStops, maxDetourFactor: cfg.maxDetourFactor,
    serviceMinutes: cfg.serviceMinutes, maxRouteMinutes: cfg.maxRouteMinutes, maxWaitMinutes: cfg.maxWaitMinutes, ...(endBy ? { endBy } : {}) });
  const total = (p: RoutePlan, from: LatLng | null) => p.estMinutes + (from && p.stops[0] ? travel.minutes(from, p.stops[0].at) : 0);
  const near = (o: RoutableOrder, stops: LatLng[]) => stops.some((s) => travel.miles(s, o.pickup) <= cfg.compatibilityMiles);

  // 1. existing-route insertion (routes that have not started)
  const insertions: Insertion[] = [];
  for (const r of open) {
    let visits = r.visits;
    const members = new Map(r.orders.map((o) => [o.id, o]));
    const c = base(r.start, r.startAt, r.capacityParcels, r.maxWeightGrams, r.endBy);
    for (const o of [...pool.values()]) {
      const stops = [...members.values()].flatMap((m) => [m.pickup, m.dropoff]);
      if (!near(o, stops)) continue;
      const before = evaluateSequence(visits, members, c, travel);
      const all = new Map(members); all.set(o.id, o);
      const ins = bestInsertion(visits, o, all, c, travel);
      if (!ins) continue;
      const added = total(ins.plan, r.startAt) - total(before, r.startAt);
      if (added > cfg.maxInsertionMinutes) continue;
      visits = ins.seq; members.set(o.id, o); pool.delete(o.id);
      insertions.push({ routeId: r.id, orderId: o.id, addedMinutes: Math.round(added), plan: ins.plan, visits });
      explanation.push(`inserted ${o.id.slice(0, 8)} into route ${r.id.slice(0, 8)} (+${Math.round(added)} min)`);
    }
  }

  // 2. one reserved route per courier free within the window, soonest free first
  const free = couriers.filter((k) => !k.reserved && k.freeAt <= horizonEnd && k.freeAt < k.shiftEnd)
    .sort((a, b) => a.freeAt.getTime() - b.freeAt.getTime() || a.id.localeCompare(b.id));
  const routes: NewRoute[] = [];
  const waiting = new Set<string>(), thin = new Set<string>();
  /** True while every order in the plan still arrives in its window after leaving `slack` minutes later. */
  const canWait = (plan: RoutePlan, at: Date, slack: number) => plan.stops.every((s) => {
    if (s.kind !== "dropoff") return true;
    const o = pool.get(s.orderId)!;
    return !aging(o) && !!o.windowEnd && o.windowEnd.getTime() - s.eta.getTime() > slack * 60000 && o.windowEnd > at;
  });
  /** True when an order in the plan is late, or would be if the route left `riskMinutes` later. */
  const atRisk = (plan: RoutePlan) => !!cfg.onTime && plan.stops.some((s) => s.kind === "dropoff" && (lostWindow.has(s.orderId) || !!pool.get(s.orderId)!.late
    || (pool.get(s.orderId)!.windowEnd?.getTime() ?? Infinity) - s.eta.getTime() < cfg.onTime!.riskMinutes * 60000));
  for (const k of free) {
    if (!pool.size) break;
    const start = k.freeAt > now ? k.freeAt : now;
    const reachable = [...pool.values()].filter((o) => travel.miles(k.at, o.pickup) <= cfg.maxDeadheadMiles);
    if (!reachable.length) { explanation.push(`courier ${k.id.slice(0, 8)}: no order within ${cfg.maxDeadheadMiles} mi`); continue; }
    // seed: aging orders first (starvation), then least deadhead weighted by urgency (backhaul from the courier's predicted position)
    const score = (o: PendingOrder) => {
      const reach = travel.minutes(k.at, o.pickup), left = Math.max(0, (urgency(o) - start.getTime()) / 60000);
      if (!cfg.onTime) return (aging(o) ? -1e6 - ageMin(o, now) : 0) + reach + 0.25 * left;
      return lostWindow.has(o.id) ? 1e5 + reach : Math.min(left, 1e4) + reach;
    };
    const seeds = [...reachable].sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id)).slice(0, 5);
    let chosen: { plan: RoutePlan; visits: Visit[]; c: RouteConstraints; why: string[]; perOrder: number } | null = null;
    let refused = 0, waits = 0;
    for (const s of seeds) {
      if (!pool.has(s.id)) continue;
      // depart so as to arrive when the merchant is ready (readiness synchronization), never before the courier is free
      const depart = new Date(Math.max(start.getTime(), s.readyAt.getTime() - travel.minutes(k.at, s.pickup) * 60000));
      const c = base(depart, k.at, k.capacityParcels, k.maxWeightGrams, k.shiftEnd);
      const b = buildRoute([s], c, travel);
      if (!b.plan.feasible || b.unassigned.length) continue;
      let visits = b.visits, plan = b.plan;
      const members = new Map<string, RoutableOrder>([[s.id, s]]);
      // grow: compatible orders nearest the route first; each insertion must keep every hard constraint
      const cands = [...pool.values()].filter((o) => o.id !== s.id && (cfg.density || near(o, [s.pickup, s.dropoff])))
        .sort((a, b2) => travel.miles(s.pickup, a.pickup) - travel.miles(s.pickup, b2.pickup) || a.id.localeCompare(b2.id));
      for (const o of cands) {
        if (cfg.density && !near(o, [...members.values()].flatMap((m) => [m.pickup, m.dropoff]))) continue;
        const all = new Map(members); all.set(o.id, o);
        const ins = bestInsertion(visits, o, all, c, travel);
        if (!ins || total(ins.plan, k.at) - total(plan, k.at) > cfg.maxInsertionMinutes) continue;
        visits = ins.seq; plan = ins.plan; members.set(o.id, o);
      }
      if (!viable(plan, k, atRisk(plan))) { refused++; for (const id of plan.orderIds) thin.add(id); continue; }
      const perOrder = total(plan, k.at) / plan.orderIds.length;
      if (cfg.density) {
        if (plan.orderIds.length < cfg.density.minOrders && canWait(plan, now, cfg.density.slackMinutes)) { waits++; for (const id of plan.orderIds) waiting.add(id); continue; }
        // an aging order goes first even if another seed would make a fuller route
        if (chosen && (aging(seeds[0]!) || chosen.perOrder <= perOrder)) continue;
      }
      chosen = { plan, visits, c, why: b.explanation.slice(0, 2), perOrder };
      if (!cfg.density) break;
    }
    if (!chosen && waits) { explanation.push(`courier ${k.id.slice(0, 8)}: ${waits} route(s) wait to combine with more orders`); continue; }
    if (!chosen) { explanation.push(`courier ${k.id.slice(0, 8)}: no feasible${refused ? " and viable" : ""} seed (windows, readiness, shift end${refused ? ", economics" : ""})`); continue; }
    for (const id of chosen.plan.orderIds) pool.delete(id);
    routes.push({ courierId: k.id, plan: chosen.plan, visits: chosen.visits, orderIds: chosen.plan.orderIds, start: chosen.c.start,
      explanation: [`courier ${k.id.slice(0, 8)} free ${start.toISOString().slice(11, 16)}Z`, `${chosen.plan.orderIds.length} order(s), deadhead ${chosen.plan.deadheadMiles} mi`, ...chosen.why] });
  }

  // 3. everything else is carried with a reason (never dropped silently)
  const exhausted = routes.length >= free.length;
  for (const o of pool.values()) carried.push({ orderId: o.id, reason: exhausted ? "no_free_courier" : waiting.has(o.id) ? "waiting_to_combine" : thin.has(o.id) ? "earns_too_little_for_now" : "no_compatible_courier" });
  const unplanned = new Set(carried.map((x) => x.orderId));
  const escalations = orders.filter((o) => (aging(o) && unplanned.has(o.id)) || lateRecovery.includes(o.id))
    .map((o) => ({ orderId: o.id, ageMinutes: Math.round(ageMin(o, now)), reason: lateRecovery.includes(o.id) ? "window_missed" as const : "aging" as const }));
  return { routes, insertions, carried, escalations, freeCouriers: free.length, explanation };
}

