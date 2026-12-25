import type { LatLng, TravelProvider } from "../geo";

/**
 * B08 constraint-aware routing. Deterministic heuristics (cheapest insertion + relocate improvement) — inexpensive,
 * explainable and provider-agnostic. Hard constraints (precedence, capacity, time windows, max detour) are checked
 * before any score is considered; infeasible plans are never returned as feasible.
 */
export interface RoutableOrder {
  id: string;
  merchantId: string;
  pickup: LatLng;
  dropoff: LatLng;
  windowStart?: Date | null;
  windowEnd?: Date | null;
  readyAt?: Date | null; // B73: merchant readiness; a courier arriving earlier waits (bounded by maxWaitMinutes)
  packages: number;
  weightGrams: number;
  revenueCents: number;
}

export interface RouteConstraints {
  start: Date;
  startAt?: LatLng | null; // courier position (deadhead origin); unknown -> deadhead 0, flagged
  capacityParcels: number;
  maxWeightGrams: number;
  maxStops: number;
  maxDetourFactor: number; // order's on-route loaded miles <= direct miles x factor (+ 1 mi grace)
  serviceMinutes: number;
  maxRouteMinutes?: number; // shift/route duration cap (first stop -> last stop)
  maxWaitMinutes?: number; // B73: longest acceptable wait at one pickup for merchant readiness
  endBy?: Date; // B73: the courier's shift end; the last stop must finish by then
}

export type StopKind = "pickup" | "dropoff";
export interface PlannedStop { orderId: string; kind: StopKind; at: LatLng; eta: Date; legMiles: number; waitMinutes: number }
export interface Visit { orderId: string; kind: StopKind }

export interface RoutePlan {
  feasible: boolean;
  violations: string[];
  stops: PlannedStop[];
  orderIds: string[];
  deadheadMiles: number;
  loadedMiles: number; // first pickup -> last stop
  estMinutes: number; // first pickup -> last stop incl. service & waits
  revenueCents: number;
  lateStops: number;
  minSlackMinutes: number | null;
  distanceSource: TravelProvider["source"];
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const addMin = (d: Date, m: number) => new Date(d.getTime() + m * 60000);

export function evaluateSequence(visits: Visit[], orders: Map<string, RoutableOrder>, c: RouteConstraints, travel: TravelProvider): RoutePlan {
  const violations: string[] = [];
  const stops: PlannedStop[] = [];
  const seenPickup = new Set<string>();
  const done = new Set<string>();
  let load = 0, weight = 0, loaded = 0, deadhead = 0, late = 0;
  let firstArrival: Date | null = null;
  let minSlack: number | null = null;
  let pos: LatLng | null = c.startAt ?? null;
  let clock = c.start;
  const pickupMilesMark = new Map<string, number>();
  for (const [idx, v] of visits.entries()) {
    const o = orders.get(v.orderId);
    if (!o) { violations.push(`unknown order ${v.orderId}`); continue; }
    const at = v.kind === "pickup" ? o.pickup : o.dropoff;
    const leg = pos ? travel.miles(pos, at) : 0;
    const legMin = pos ? travel.minutes(pos, at) : 0;
    if (idx === 0) deadhead = leg; else loaded += leg;
    clock = addMin(clock, legMin);
    if (idx === 0) firstArrival = clock;
    let wait = 0;
    if (v.kind === "pickup") {
      if (o.readyAt && clock < o.readyAt) {
        wait = (o.readyAt.getTime() - clock.getTime()) / 60000; clock = o.readyAt;
        if (c.maxWaitMinutes !== undefined && wait > c.maxWaitMinutes) violations.push(`merchant wait ${Math.ceil(wait)} min at ${o.id} exceeds ${c.maxWaitMinutes}`);
      }
      if (seenPickup.has(o.id)) violations.push(`duplicate pickup for ${o.id}`);
      seenPickup.add(o.id); load += o.packages; weight += o.weightGrams; pickupMilesMark.set(o.id, loaded);
      if (load > c.capacityParcels) violations.push(`capacity exceeded at pickup of ${o.id} (${load}/${c.capacityParcels} parcels)`);
      if (weight > c.maxWeightGrams) violations.push(`weight exceeded at pickup of ${o.id}`);
    } else {
      if (!seenPickup.has(o.id)) violations.push(`precedence: drop-off before pickup for ${o.id}`);
      if (done.has(o.id)) violations.push(`duplicate drop-off for ${o.id}`);
      done.add(o.id); load -= o.packages; weight -= o.weightGrams;
      if (o.windowStart && clock < o.windowStart) {
        wait = (o.windowStart.getTime() - clock.getTime()) / 60000; clock = o.windowStart;
        if (c.maxWaitMinutes !== undefined && wait > c.maxWaitMinutes) violations.push(`early arrival: ${Math.ceil(wait)} min wait at drop-off of ${o.id} exceeds ${c.maxWaitMinutes}`);
      }
      if (o.windowEnd) {
        const slack = (o.windowEnd.getTime() - clock.getTime()) / 60000;
        minSlack = minSlack === null ? slack : Math.min(minSlack, slack);
        if (slack < 0) { late++; violations.push(`time window missed for ${o.id} by ${Math.ceil(-slack)} min`); }
      }
      const onRoute = loaded - (pickupMilesMark.get(o.id) ?? 0);
      const direct = travel.miles(o.pickup, o.dropoff);
      if (onRoute > direct * c.maxDetourFactor + 1) violations.push(`detour limit exceeded for ${o.id} (${round2(onRoute)} vs ${round2(direct)} mi direct)`);
    }
    clock = addMin(clock, c.serviceMinutes);
    stops.push({ orderId: o.id, kind: v.kind, at, eta: clock, legMiles: round2(leg), waitMinutes: Math.round(wait) });
    pos = at;
  }
  for (const id of seenPickup) if (!done.has(id)) violations.push(`order ${id} picked up but never delivered`);
  if (visits.length > c.maxStops) violations.push(`too many stops (${visits.length}/${c.maxStops})`);
  const estMinutes = Math.max(1, Math.ceil((clock.getTime() - (firstArrival ?? clock).getTime()) / 60000));
  if (c.maxRouteMinutes !== undefined && estMinutes > c.maxRouteMinutes) violations.push(`route duration ${estMinutes} min exceeds ${c.maxRouteMinutes}`);
  if (c.endBy && clock > c.endBy) violations.push(`route ends after the courier's shift (${clock.toISOString()})`);
  const ids = [...seenPickup];
  return {
    feasible: violations.length === 0, violations, stops, orderIds: ids, deadheadMiles: round2(deadhead), loadedMiles: round2(loaded),
    estMinutes, revenueCents: ids.reduce((s, id) => s + (orders.get(id)?.revenueCents ?? 0), 0),
    lateStops: late, minSlackMinutes: minSlack === null ? null : Math.round(minSlack), distanceSource: travel.source,
  };
}

export const cost = (p: RoutePlan) => p.deadheadMiles + p.loadedMiles + p.estMinutes / 60;

export function bestInsertion(seq: Visit[], o: RoutableOrder, orders: Map<string, RoutableOrder>, c: RouteConstraints, t: TravelProvider) {
  let best: { seq: Visit[]; plan: RoutePlan } | null = null;
  for (let i = 0; i <= seq.length; i++) {
    for (let j = i + 1; j <= seq.length + 1; j++) {
      const s = [...seq];
      s.splice(i, 0, { orderId: o.id, kind: "pickup" });
      s.splice(j, 0, { orderId: o.id, kind: "dropoff" });
      const plan = evaluateSequence(s, orders, c, t);
      if (plan.feasible && (!best || cost(plan) < cost(best.plan) - 1e-9)) best = { seq: s, plan };
    }
  }
  return best;
}

/** Build one route over the given orders. Orders that cannot be inserted feasibly are returned as unassigned. */
export function buildRoute(input: RoutableOrder[], c: RouteConstraints, travel: TravelProvider) {
  const orders = new Map(input.map((o) => [o.id, o]));
  const sorted = [...input].sort((a, b) => (a.windowEnd?.getTime() ?? Infinity) - (b.windowEnd?.getTime() ?? Infinity) || a.id.localeCompare(b.id));
  let seq: Visit[] = [];
  const unassigned: string[] = [];
  const explanation: string[] = [];
  for (const o of sorted) {
    const ins = bestInsertion(seq, o, orders, c, travel);
    if (ins) { seq = ins.seq; explanation.push(`inserted ${o.id.slice(0, 8)} at lowest added cost`); }
    else { unassigned.push(o.id); explanation.push(`${o.id.slice(0, 8)} unassigned: no feasible insertion under hard constraints`); }
  }
  // relocate improvement: remove each order and re-insert at its best position while cost improves
  for (let iter = 0, improved = true; improved && iter < 20; iter++) {
    improved = false;
    for (const id of [...new Set(seq.map((v) => v.orderId))].sort()) {
      const without = seq.filter((v) => v.orderId !== id);
      const ins = bestInsertion(without, orders.get(id)!, orders, c, travel);
      if (ins && cost(ins.plan) < cost(evaluateSequence(seq, orders, c, travel)) - 1e-6) {
        seq = ins.seq; improved = true; explanation.push(`relocated ${id.slice(0, 8)} to reduce cost`);
      }
    }
  }
  const plan = evaluateSequence(seq, orders, c, travel);
  return { plan, visits: seq, unassigned, explanation };
}

/** Greedy geographic clustering into routes: seed by earliest deadline, grow by nearest pickup while feasible. */
export function planRoutes(input: RoutableOrder[], c: RouteConstraints, travel: TravelProvider, maxRoutes = 20) {
  const remaining = new Map(input.map((o) => [o.id, o]));
  const routes: ReturnType<typeof buildRoute>[] = [];
  const unroutable: string[] = [];
  while (remaining.size && routes.length < maxRoutes) {
    const seed = [...remaining.values()].sort((a, b) => (a.windowEnd?.getTime() ?? Infinity) - (b.windowEnd?.getTime() ?? Infinity) || a.id.localeCompare(b.id))[0]!;
    const near = [...remaining.values()].filter((o) => o.id !== seed.id)
      .sort((a, b) => travel.miles(seed.pickup, a.pickup) - travel.miles(seed.pickup, b.pickup) || a.id.localeCompare(b.id));
    let members = [seed];
    let built = buildRoute(members, c, travel);
    if (!built.plan.feasible || built.unassigned.length) { unroutable.push(seed.id); remaining.delete(seed.id); continue; }
    for (const cand of near) {
      const trial = buildRoute([...members, cand], c, travel);
      if (trial.plan.feasible && trial.unassigned.length === 0) { members = [...members, cand]; built = trial; }
    }
    routes.push(built);
    for (const m of members) remaining.delete(m.id);
  }
  return { routes, unroutable: [...unroutable, ...remaining.keys()] };
}

export interface ScoredAlternative {
  name: string; feasible: boolean; violations: string[]; totalMiles: number; deadheadRatio: number; minutes: number;
  courierPayCents: number; courierNetHourlyCents: number; deliveriesPerHour: number; contributionCents: number; onTimeProbability: number;
}

/**
 * Compare alternatives with the mandated metrics. Pay comes from the caller's floor-respecting pay function, so
 * optimization can never undercut courier protections. Ranking: feasible first, then contribution, then miles.
 */
export function scoreAlternative(name: string, plan: RoutePlan, payFor: (p: RoutePlan) => number, variableCostsCents: number, vehicleCost: number): ScoredAlternative {
  const pay = payFor(plan);
  const total = plan.deadheadMiles + plan.loadedMiles;
  const hours = Math.max(plan.estMinutes, 1) / 60;
  const deliveries = plan.orderIds.length;
  const onTime = plan.minSlackMinutes === null ? 0.9 : Math.max(0.5, Math.min(0.99, 0.75 + plan.minSlackMinutes / 120)); // heuristic estimate
  return {
    name, feasible: plan.feasible, violations: plan.violations, totalMiles: round2(total), deadheadRatio: total ? round2(plan.deadheadMiles / total) : 0,
    minutes: plan.estMinutes, courierPayCents: pay, courierNetHourlyCents: Math.trunc((pay - Math.round(total * vehicleCost)) / hours),
    deliveriesPerHour: round2(deliveries / hours), contributionCents: plan.revenueCents - pay - variableCostsCents, onTimeProbability: round2(onTime),
  };
}

export function rankAlternatives(alts: ScoredAlternative[]): ScoredAlternative[] {
  return [...alts].sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.contributionCents - a.contributionCents || a.totalMiles - b.totalMiles);
}
