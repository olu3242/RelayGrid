import { ApproximateTravel, type LatLng } from "../geo";
import { planRoutes, buildRoute, type RoutePlan } from "../routing/optimizer";
import { attributableReturnMiles, courierFloorPay, courierFormulaPay, minContribution, quoteOrder, variableCosts } from "../pricing/engine";
import { PILOT_COMPENSATION, PILOT_PRICING } from "../pricing/policy";
import { planCapacityAware, CAPACITY_DEFAULT, type DensityConfig, type OnTimeConfig, type CourierState, type PendingOrder } from "../dispatch/capacity-aware";
import { promiseFits, type Span } from "../dispatch/promise";
import { generateDemand, SA_ZONES, DENSITY_EXPERIMENT_DEFAULT, type DensityExperimentConfig } from "./density-experiment";

/**
 * B73 benchmark: the wave planner (production behaviour before B73: hourly waves over all ready demand, routes offered to
 * whichever courier is free, unaccepted routes released to the next wave) against the capacity-aware planner, on identical
 * demand (same seed), couriers, shifts, pricing and compensation. Discrete-event simulation; acceptance is assumed for a
 * free, eligible courier in both engines. Distances are APPROXIMATE (L28): miles and empty-mile shares are modelled.
 *
 * Every demanded order ends in one bucket: completed (by its window end), delayed (delivered after it), unserved (never
 * delivered in the horizon), rejected (no feasible single-order route, or never passing the economics gate). `carried` counts
 * carry-overs to the next day. Nothing is excluded from the totals because it is unfavourable.
 */
export interface BenchmarkConfig extends DensityExperimentConfig {
  shiftStartLocal: number; shiftEndLocal: number;  // minutes after local midnight (America/Chicago, CST in January)
  waveMinutes: number[];                            // local wave times (wave engine)
  density?: DensityConfig;                          // B109 (capacity engine only)
  onTime?: OnTimeConfig;                            // B117 (capacity engine only)
  promisePerHour?: number;                          // B116: book only times that fit, at this many deliveries per courier hour
  windowMinutes?: number;                           // B126: length of every scheduled time (120 when left out); immediate orders keep 75 minutes
}
export const BENCHMARK_DEFAULT: BenchmarkConfig = {
  ...DENSITY_EXPERIMENT_DEFAULT, ordersPerDay: 60, couriers: 4,
  shiftStartLocal: 8 * 60 + 30, shiftEndLocal: 18 * 60, waveMinutes: [510, 570, 630, 690, 750, 810, 870, 930],
};

export interface EngineResult {
  engine: "wave" | "capacity";
  orders: { demanded: number; completed: number; delayed: number; unserved: number; rejected: number; outsideBoundary: number; carried: number };
  routes: number; ordersPerRoute: number;
  deliveriesPerEngagedHour: number; engagedHours: number; availableHours: number; utilization: number;
  emptyMileShare: number; emptyBreakdown: { deadhead: number; unloadedInRoute: number; endOfDayReturn: number }; totalMiles: number;
  courier: { meanNetPerEngagedHourCents: number; netPerAvailableHourCents: number; netPerEngagedHourInclReturnCents: number; minPayOverFloorCents: number };
  contributionCents: number; economicsFailures: number; releasedRoutes: number;
  meanLatenessMinutesOfDelayed: number;
  /** B116. `moved` got a later time than asked for and is measured against that time; `declined` found no time in two days. */
  booking: { asked: number; kept: number; moved: number; declined: number; meanMoveHours: number };
}

const CST = 6 * 60; // UTC offset in minutes (January, no DST)
interface SimOrder extends PendingOrder { originalEnd: Date; carriedTimes: number; priceCents: number; day: number }

function emptyInRoute(plan: RoutePlan) {
  let load = 0, empty = 0;
  for (const [i, s] of plan.stops.entries()) { if (i > 0 && load === 0) empty += s.legMiles; load += s.kind === "pickup" ? 1 : -1; }
  return empty;
}

export function runEngine(engine: "wave" | "capacity", cfg: BenchmarkConfig = BENCHMARK_DEFAULT): EngineResult {
  const pricing = cfg.pricing ?? PILOT_PRICING, comp = cfg.compensation ?? PILOT_COMPENSATION, p = pricing.params, c = comp.params;
  const travel = new ApproximateTravel(p.detour_factor_bps, p.avg_speed_mph);
  const demand = generateDemand(cfg);
  if (cfg.windowMinutes) for (const o of demand.orders) if (!o.immediate) o.windowEnd = new Date(o.windowStart!.getTime() + cfg.windowMinutes * 60000);
  const dayStartUtc = (d: number) => Date.UTC(2027, 0, 4 + d) + CST * 60000;      // local midnight in UTC ms
  const at = (d: number, localMin: number) => new Date(dayStartUtc(d) + localMin * 60000);
  const orders: SimOrder[] = demand.orders.map((o) => {
    const ready = o.immediate ? o.windowStart! : new Date(o.windowStart!.getTime() - 60 * 60000);
    return { ...o, readyAt: ready, createdAt: new Date(ready.getTime() - 30 * 60000), originalEnd: o.windowEnd!, carriedTimes: 0,
      priceCents: quoteOrder({ loadedMiles: travel.miles(o.pickup, o.dropoff), extraStops: 0, packageCount: 1, serviceLevel: o.immediate ? "standard" : "scheduled",
        distanceSource: "approximate" }, pricing, comp).price_cents, revenueCents: 0, day: o.day };
  });
  const byId = new Map(orders.map((o) => [o.id, o]));
  for (const o of orders) o.revenueCents = o.priceCents;
  // B116: orders are booked in the order they come in; a time that does not fit moves to the next free 2-hour window
  const booking = { asked: orders.length, kept: orders.length, moved: 0, declined: 0, meanMoveHours: 0 };
  const declined = new Set<string>();
  if (cfg.promisePerHour) {
    const shifts: Span[] = Array.from({ length: cfg.days }, (_, d) => Array.from({ length: cfg.couriers }, () => ({ start: at(d, cfg.shiftStartLocal), end: at(d, cfg.shiftEndLocal) }))).flat();
    const booked: Span[] = []; let moveMs = 0;
    for (const o of [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))) {
      const want = { start: o.windowStart!, end: o.windowEnd! };
      const later = Array.from({ length: 2 * 16 }, (_, i) => at(o.day + Math.floor(i / 16), 540 + (i % 16) * 30)).filter((t) => t > want.start).map((t) => ({ start: t, end: new Date(t.getTime() + 120 * 60000) }));
      const slot = [want, ...later].find((s) => promiseFits(booked, shifts, cfg.promisePerHour!, s));
      if (!slot) { declined.add(o.id); continue; }
      booked.push(slot);
      if (slot === want) continue;
      booking.moved++; moveMs += slot.start.getTime() - want.start.getTime();
      o.windowStart = slot.start; o.windowEnd = slot.end; o.originalEnd = slot.end;
      o.readyAt = new Date(Math.max(o.readyAt.getTime(), slot.start.getTime() - 60 * 60000)); o.day = Math.round((at(0, 0).getTime() - slot.start.getTime()) / -86_400_000 - 0.5);
    }
    booking.declined = declined.size; booking.kept = orders.length - booking.moved - declined.size;
    booking.meanMoveHours = booking.moved ? Math.round(moveMs / booking.moved / 360_000) / 10 : 0;
  }
  // identical courier homes for both engines: spread over the zones with the most demand
  const zones = Object.keys(SA_ZONES).map((z) => ({ z, n: demand.orders.filter((o) => o.zone === z).length })).sort((a, b) => b.n - a.n || a.z.localeCompare(b.z));
  const homes: LatLng[] = Array.from({ length: cfg.couriers }, (_, i) => SA_ZONES[zones[i % zones.length]!.z]!);
  const vcost = c.default_vehicle_cost_cents_per_mile;
  const delivered = new Map<string, Date>();
  const rejected = new Set<string>();
  let routes = 0, routeOrders = 0, engagedMin = 0, dead = 0, unloaded = 0, loaded = 0, ret = 0, pay = 0, minOverFloor = Infinity, contribution = 0, econFail = 0, released = 0;
  const lastEconFail = new Set<string>();
  // rejected: no feasible single-order route even with the order's own merchant as start at its ready time
  for (const o of orders) {
    if (declined.has(o.id)) continue;
    const b = buildRoute([o], { start: o.readyAt, startAt: o.pickup, capacityParcels: 8, maxWeightGrams: 40000, maxStops: 2, maxDetourFactor: 2, serviceMinutes: p.service_minutes_per_stop, maxRouteMinutes: 180 }, travel);
    if (!b.plan.feasible) rejected.add(o.id);
  }
  let pending = orders.filter((o) => !rejected.has(o.id) && !declined.has(o.id));
  // B74: under a policy with the working-hour floor, the route is also charged expected merchant waiting and the attributable
  // return from its last stop to the courier's base (as app_private.offer_economics); under v2 both are 0.
  const economics = (plan: RoutePlan, dhMiles: number, dhMin: number, home?: LatLng, atRisk = false) => {
    const wait = plan.stops.filter((s) => s.kind === "pickup").length * (c.expected_wait_minutes_per_pickup ?? 0);
    const engaged = Math.ceil(dhMin + plan.estMinutes) + wait, paidMiles = dhMiles + plan.loadedMiles;
    const retMiles = home ? attributableReturnMiles(travel.miles(plan.stops.at(-1)!.at, home), c) : 0;
    const floor = courierFloorPay(paidMiles, engaged, vcost, c, { miles: retMiles, minutes: Math.ceil((retMiles / p.avg_speed_mph) * 60) });
    const routePay = Math.max(floor, courierFormulaPay(paidMiles, engaged, Math.max(0, plan.stops.length - 2), c));
    const prices = plan.orderIds.map((id) => byId.get(id)!.priceCents);
    const revenue = prices.reduce((a, b) => a + b, 0), variable = prices.reduce((a, x) => a + variableCosts(x, p).total, 0);
    const net = revenue - routePay - variable;
    return { pass: net >= (atRisk ? 0 : minContribution(revenue, c)), engaged, floor, routePay, net, paidMiles };
  };
  const commit = (plan: RoutePlan, k: { at: LatLng; freeAt: Date }, dhMiles: number, e: ReturnType<typeof economics>) => {
    routes++; routeOrders += plan.orderIds.length; engagedMin += e.engaged; dead += dhMiles; unloaded += emptyInRoute(plan); loaded += plan.loadedMiles;
    pay += e.routePay; minOverFloor = Math.min(minOverFloor, e.routePay - e.floor); contribution += e.net;
    for (const s of plan.stops) if (s.kind === "dropoff") delivered.set(s.orderId, s.eta);
    for (const id of plan.orderIds) lastEconFail.delete(id);
    const last = plan.stops.at(-1)!; k.at = last.at; k.freeAt = last.eta;
  };

  for (let d = 0; d < cfg.days; d++) {
    const shiftStart = at(d, cfg.shiftStartLocal), shiftEnd = at(d, cfg.shiftEndLocal);
    const couriers = homes.map((h, i) => ({ id: `k${i + 1}`, home: h, at: h, freeAt: shiftStart, used: false }));
    const today = () => pending.filter((o) => o.day <= d && !delivered.has(o.id));
    if (engine === "wave") {
      for (const w of cfg.waveMinutes) {
        const now = at(d, w), start = new Date(now.getTime() + 30 * 60000);
        const ready = today().filter((o) => o.readyAt <= start);
        if (!ready.length) continue;
        const { routes: rs } = planRoutes(ready, { start, capacityParcels: 12, maxWeightGrams: 40000, maxStops: 16, maxDetourFactor: 2,
          serviceMinutes: p.service_minutes_per_stop, maxRouteMinutes: 180 }, travel, 200);
        for (const r of rs) {
          const first = r.plan.stops[0]!;
          const firstOrder = byId.get(first.orderId)!;
          // a courier accepts if free in time to reach the first pickup within 15 minutes of its planned time
          const cand = couriers.map((k) => ({ k, dh: travel.miles(k.at, firstOrder.pickup), dhMin: travel.minutes(k.at, firstOrder.pickup) }))
            .filter((x) => x.k.freeAt.getTime() + x.dhMin * 60000 <= first.eta.getTime() - p.service_minutes_per_stop * 60000 + 15 * 60000)
            .sort((a, b) => a.k.freeAt.getTime() - b.k.freeAt.getTime() || a.k.id.localeCompare(b.k.id));
          if (!cand[0]) { released++; continue; }
          // the route's ETAs assume the courier starts at `start`; re-time from the courier's own position and free time
          const startK = new Date(Math.max(cand[0].k.freeAt.getTime(), now.getTime()));
          const re = buildRoute(r.plan.orderIds.map((id) => byId.get(id)!), { start: startK, startAt: cand[0].k.at, capacityParcels: 12, maxWeightGrams: 40000,
            maxStops: 16, maxDetourFactor: 2, serviceMinutes: p.service_minutes_per_stop, maxRouteMinutes: 240 }, travel);
          const plan = re.plan.stops.length ? re.plan : r.plan;
          if (plan.stops.at(-1)!.eta > shiftEnd) { released++; continue; }
          const e = economics(plan, plan.deadheadMiles, travel.minutes(cand[0].k.at, firstOrder.pickup), cand[0].k.home);
          if (!e.pass) { econFail++; for (const id of plan.orderIds) lastEconFail.add(id); continue; }
          cand[0].k.used = true; commit(plan, cand[0].k, plan.deadheadMiles, e);
        }
      }
    } else {
      // event-driven: plan whenever an order enters the dispatch window or a courier becomes free
      const events = new Set<number>([shiftStart.getTime()]);
      for (const o of today()) for (const t of [o.readyAt.getTime() - CAPACITY_DEFAULT.horizonMinutes * 60000, o.readyAt.getTime()]) events.add(Math.max(shiftStart.getTime(), t));
      const seen = new Set<number>();
      while (true) {
        const next = [...events].filter((t) => !seen.has(t) && t < shiftEnd.getTime()).sort((a, b) => a - b)[0];
        if (next === undefined) break;
        seen.add(next);
        const now = new Date(next);
        const states: CourierState[] = couriers.map((k) => ({ id: k.id, at: k.at, freeAt: k.freeAt > now ? k.freeAt : now, shiftEnd, capacityParcels: 12, maxWeightGrams: 40000 }));
        const pool = today().map((o) => ({ ...o, createdAt: o.carriedTimes ? at(d, cfg.shiftStartLocal - 120) : o.createdAt }));
        const plan = planCapacityAware(pool, states, [], { ...CAPACITY_DEFAULT, now, ...(cfg.density ? { density: cfg.density } : {}), ...(cfg.onTime ? { onTime: cfg.onTime } : {}) }, travel,
          (rp, k, risk) => economics(rp, rp.deadheadMiles, travel.minutes(k.at, rp.stops[0]!.at), couriers.find((x) => x.id === k.id)!.home, risk).pass);
        if (plan.carried.some((x) => x.reason === "waiting_to_combine") || (cfg.onTime && plan.carried.some((x) => ["no_compatible_courier", "earns_too_little_for_now"].includes(x.reason)))) events.add(next + 10 * 60000);   // look again in 10 minutes
        for (const r of plan.routes) {
          const k = couriers.find((x) => x.id === r.courierId)!;
          const e = economics(r.plan, r.plan.deadheadMiles, travel.minutes(k.at, r.plan.stops[0]!.at), k.home, !!cfg.onTime);   // the planner already applied the gate
          if (!e.pass) { econFail++; for (const id of r.orderIds) lastEconFail.add(id); continue; }
          k.used = true; commit(r.plan, k, r.plan.deadheadMiles, e); events.add(k.freeAt.getTime());
        }
      }
    }
    for (const k of couriers) if (k.used) ret += travel.miles(k.at, k.home);
    // carry everything not delivered to the next day: ready at the next shift start, a fresh 2-hour window
    for (const o of today()) {
      if (d === cfg.days - 1) break;
      o.carriedTimes++; o.day = d + 1;
      o.readyAt = at(d + 1, cfg.shiftStartLocal + 30); o.windowStart = o.readyAt; o.windowEnd = new Date(o.readyAt.getTime() + 120 * 60000);
    }
    pending = pending.filter((o) => !delivered.has(o.id));
  }
  const completed = orders.filter((o) => delivered.has(o.id) && delivered.get(o.id)! <= o.originalEnd).length;
  const delayedList = orders.filter((o) => delivered.has(o.id) && delivered.get(o.id)! > o.originalEnd);
  const neverEcon = orders.filter((o) => !delivered.has(o.id) && lastEconFail.has(o.id)).length;
  const unserved = orders.filter((o) => !delivered.has(o.id) && !rejected.has(o.id) && !declined.has(o.id)).length - neverEcon;
  const totalMiles = loaded + dead + ret, empty = dead + unloaded + ret, hours = engagedMin / 60;
  const availableHours = cfg.days * cfg.couriers * (cfg.shiftEndLocal - cfg.shiftStartLocal) / 60;
  const r2 = (x: number) => Math.round(x * 100) / 100, r3 = (x: number) => Math.round(x * 1000) / 1000;
  const netNoReturn = pay - (loaded + dead) * vcost, netInclReturn = netNoReturn - ret * vcost;
  return {
    engine,
    orders: { demanded: orders.length + demand.outsideBoundary.length, completed, delayed: delayedList.length, unserved, rejected: rejected.size + neverEcon,
      outsideBoundary: demand.outsideBoundary.length, carried: orders.reduce((s, o) => s + o.carriedTimes, 0) },
    routes, ordersPerRoute: routes ? r2(routeOrders / routes) : 0,
    deliveriesPerEngagedHour: hours ? r2(delivered.size / hours) : 0, engagedHours: r2(hours), availableHours, utilization: r3(hours / availableHours),
    emptyMileShare: totalMiles ? r3(empty / totalMiles) : 0, emptyBreakdown: { deadhead: r2(dead), unloadedInRoute: r2(unloaded), endOfDayReturn: r2(ret) }, totalMiles: r2(totalMiles),
    courier: { meanNetPerEngagedHourCents: hours ? Math.round(netNoReturn / hours) : 0, netPerAvailableHourCents: Math.round(netInclReturn / availableHours),
      netPerEngagedHourInclReturnCents: hours ? Math.round(netInclReturn / (hours + ret / p.avg_speed_mph)) : 0, minPayOverFloorCents: routes ? minOverFloor : 0 },
    contributionCents: contribution, economicsFailures: econFail, releasedRoutes: released,
    meanLatenessMinutesOfDelayed: delayedList.length ? Math.round(delayedList.reduce((s, o) => s + (delivered.get(o.id)!.getTime() - o.originalEnd.getTime()) / 60000, 0) / delayedList.length) : 0, booking,
  };
}

export function compareDispatch(cfg: BenchmarkConfig = BENCHMARK_DEFAULT) {
  const wave = runEngine("wave", cfg), capacity = runEngine("capacity", cfg);
  const tradeoffs: string[] = [];
  if (capacity.orders.completed + capacity.orders.delayed < wave.orders.completed + wave.orders.delayed) tradeoffs.push("capacity-aware delivers fewer orders");
  if (capacity.orders.delayed > wave.orders.delayed) tradeoffs.push(`capacity-aware delays more orders (${capacity.orders.delayed} vs ${wave.orders.delayed})`);
  if (capacity.courier.meanNetPerEngagedHourCents < wave.courier.meanNetPerEngagedHourCents) tradeoffs.push("courier net per engaged hour is lower");
  if (capacity.contributionCents < wave.contributionCents) tradeoffs.push("route contribution is lower");
  if (capacity.emptyMileShare > wave.emptyMileShare) tradeoffs.push("empty-mile share is higher");
  const { pricing: _p, compensation: _c, ...config } = cfg;
  return { config, distanceQuality: "APPROXIMATE" as const, acceptance: "assumed for a free eligible courier (both engines)", wave, capacity, tradeoffs };
}
