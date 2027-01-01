import { CourierCompensationParams, MerchantPricingParams, type Policy } from "@/domains/pricing/policy";
import { attributableReturnMiles, courierFloorPay, courierFormulaPay, quoteOrder, variableCosts, type Quote } from "@/domains/pricing/engine";
import { ApproximateTravel, approxRoadMiles } from "@/domains/geo";
import { planRoutes, type RoutableOrder } from "@/domains/routing/optimizer";
import { rankCouriers, type CourierCandidate } from "@/domains/dispatch/planner";
import type { Q } from "../db";
import { routingFromEnv, type RouteEstimate, type RoutingProvider } from "../adapters/routing";

/** Active policies are always read from the database (versioned, immutable); TS constants are never used as a fallback. */
export async function loadPolicies(q: Q) {
  const rows = await q<{ kind: string; version: string; params: unknown }>(
    "select (p).kind, (p).version, (p).params from (select public.active_policy('merchant_pricing') p union all select public.active_policy('courier_compensation')) x",
  );
  const m = rows.find((r) => r.kind === "merchant_pricing"), c = rows.find((r) => r.kind === "courier_compensation");
  if (!m || !c) throw new Error("No active pricing/compensation policy — quoting is blocked");
  return {
    pricing: { version: m.version, params: MerchantPricingParams.parse(m.params) } as Policy<MerchantPricingParams>,
    compensation: { version: c.version, params: CourierCompensationParams.parse(c.params) } as Policy<CourierCompensationParams>,
  };
}

interface OrderRow {
  id: string; version: number; status: string; service_level: "standard" | "scheduled" | "express"; package_count: number; weight_grams: number | null;
  pickup_lat: string | null; pickup_lng: string | null; dropoff_lat: string | null; dropoff_lng: string | null; extra_stops: number;
}

/** Service-side quote: distance + policy + engine, then record_quote (DB re-validates versions and viability gate). */
export async function quoteDraftOrder(q: Q, orderId: string): Promise<Quote> {
  const [o] = await q<OrderRow>(
    `select d.id, d.version, d.status, d.service_level, d.package_count, d.weight_grams, d.pickup_lat, d.pickup_lng, d.dropoff_lat, d.dropoff_lng,
            (select count(*)::int from public.order_stops s where s.order_id = d.id) extra_stops
       from public.delivery_orders d where d.id = $1`, [orderId]);
  if (!o) throw new Error("order not found");
  if (o.status !== "draft") throw new Error(`order is ${o.status}, not draft`);
  const { pricing, compensation } = await loadPolicies(q);
  const hasCoords = [o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng].every((v) => v !== null);
  if (!hasCoords) throw new Error("order needs pickup and drop-off coordinates to be priced (no distance guessing)");
  const miles = approxRoadMiles({ lat: Number(o.pickup_lat), lng: Number(o.pickup_lng) }, { lat: Number(o.dropoff_lat), lng: Number(o.dropoff_lng) }, pricing.params.detour_factor_bps);
  const [{ t } = { t: null }] = await q<{ t: { label: string; bps: number } | null }>(   // B128: null while prices do not depend on the time
    "select public.time_price(window_start, window_end, id) t from public.delivery_orders where id = $1", [orderId]);
  const quote = quoteOrder({ loadedMiles: miles, extraStops: o.extra_stops, packageCount: o.package_count, weightGrams: o.weight_grams,
    serviceLevel: o.service_level, distanceSource: "approximate", ...(t ? { time: { label: t.label, bps: t.bps } } : {}) }, pricing, compensation);
  await q("select public.record_quote($1, $2, $3)", [orderId, o.version, JSON.stringify(quote)]);
  return quote;
}

interface ReadyRow { id: string; organization_id: string; territory_id: string; pickup_lat: string; pickup_lng: string; dropoff_lat: string; dropoff_lng: string;
  window_start: Date | null; window_end: Date | null; package_count: number; weight_grams: number | null; quoted_price_cents: number }

/** B08: plan all ready orders of a territory into routes (hard constraints first), persist via create_route_plan. */
export async function planTerritory(q: Q, territoryId: string, start: Date, opts: { maxRouteMinutes?: number; capacityParcels?: number; routing?: RoutingProvider } = {}) {
  const { pricing, compensation } = await loadPolicies(q);
  const rows = await q<ReadyRow>(
    `select id, organization_id, territory_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, window_start, window_end, package_count, weight_grams,
            coalesce(quoted_price_cents,0) quoted_price_cents
       from public.delivery_orders where status = 'ready_for_pickup' and territory_id = $1 and route_id is null
        and not exists (select 1 from public.route_additions a where a.order_id = delivery_orders.id and a.status = 'open')
        and pickup_lat is not null and dropoff_lat is not null order by id`, [territoryId]);
  const orders: RoutableOrder[] = rows.map((r) => ({ id: r.id, merchantId: r.organization_id,
    pickup: { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) }, dropoff: { lat: Number(r.dropoff_lat), lng: Number(r.dropoff_lng) },
    windowStart: r.window_start, windowEnd: r.window_end, packages: r.package_count, weightGrams: r.weight_grams ?? 1000, revenueCents: r.quoted_price_cents }));
  const travel = new ApproximateTravel(pricing.params.detour_factor_bps, pricing.params.avg_speed_mph);
  const { routes, unroutable } = planRoutes(orders, { start, capacityParcels: opts.capacityParcels ?? 12, maxWeightGrams: 40000, maxStops: 16,
    maxDetourFactor: 2, serviceMinutes: pricing.params.service_minutes_per_stop, maxRouteMinutes: opts.maxRouteMinutes ?? 180 }, travel);
  const created: { routeId: string; orders: number; targetPayCents: number; explanation: string[]; quality: string }[] = [];
  const routing = opts.routing ?? routingFromEnv(process.env, pricing.params.detour_factor_bps);
  for (const r of routes) {
    const p = r.plan;
    const miles = p.loadedMiles + compensation.params.max_unpaid_repositioning_miles; // conservative: assume max repositioning
    const minutes = p.estMinutes + Math.ceil((compensation.params.max_unpaid_repositioning_miles / pricing.params.avg_speed_mph) * 60);
    const extraStops = Math.max(0, p.stops.length - 2);
    // B74: attributable return, bounded by loaded + repositioning (triangle inequality), as the quote
    const retMiles = attributableReturnMiles(p.loadedMiles + compensation.params.max_unpaid_repositioning_miles, compensation.params);
    const ret = { miles: retMiles, minutes: Math.ceil((retMiles / pricing.params.avg_speed_mph) * 60) };
    const waitMin = p.stops.filter((s) => s.kind === "pickup").length * (compensation.params.expected_wait_minutes_per_pickup ?? 0);
    const target = Math.max(courierFormulaPay(miles, minutes, extraStops, compensation.params),
      courierFloorPay(miles, minutes + waitMin, compensation.params.default_vehicle_cost_cents_per_mile, compensation.params, ret));
    const variable = p.orderIds.reduce((s, id) => s + variableCosts(orders.find((o) => o.id === id)!.revenueCents, pricing.params).total, 0);
    const [{ id } = { id: "" }] = await q<{ id: string }>("select public.create_route_plan($1)::text id", [JSON.stringify({
      planned_start: start.toISOString(), est_minutes: p.estMinutes, target_courier_pay_cents: target, distance_source: p.distanceSource,
      declared_miles: p.loadedMiles, variable_costs_cents: variable,
      plan: { explanation: r.explanation, violations: p.violations, deadhead_assumed_miles: compensation.params.max_unpaid_repositioning_miles },
      stops: p.stops.map((s) => ({ order_id: s.orderId, kind: s.kind, planned_eta: s.eta.toISOString() })),
    })]);
    // B23: disclose distance quality. The provider (OSRM if OSRM_URL is set, else approximate) never lowers the pay basis.
    const pts = p.stops.map((s) => { const o = orders.find((x) => x.id === s.orderId)!; return s.kind === "pickup" ? o.pickup : o.dropoff; });
    const est = await routing.route(pts, start);
    await recordRouteQuality(q, id, est);
    created.push({ routeId: id, orders: p.orderIds.length, targetPayCents: target, explanation: r.explanation, quality: est.distanceQuality });
  }
  return { created, unroutable };
}

/** B09: rank candidates with the TS planner (explainable), then offer to the top N via the guarded RPC. */
export interface RouteEconomicDecision {
  status: "approved" | "deferred" | "rejected"; reasons: string[]; live_revenue_cents: number; planned_revenue_cents: number; orders: number;
  pay_basis_cents: number; pay_basis: "target" | "best_candidate"; contribution_cents: number; min_contribution_cents: number;
}

/** Rank couriers for a route with the active policies (the single ranking engine; RELAY re-ranks with it too). */
export async function rankRoute(q: Q, routeId: string) {
  const { pricing, compensation } = await loadPolicies(q);
  const [r] = await q<{ rescue: boolean; total_miles: string; est_minutes: number; revenue_cents: number; variable_costs_cents: number; first_lat: string; first_lng: string; parcels: number; weight: number;
    last_lat: string; last_lng: string; pickups: number }>(
    `select r.total_miles, r.est_minutes, r.variable_costs_cents, exists (select 1 from public.route_rescues x where x.new_route_id = r.id) rescue,
            (select s.lat from public.route_stops s where s.route_id = r.id order by seq desc limit 1) last_lat,
            (select s.lng from public.route_stops s where s.route_id = r.id order by seq desc limit 1) last_lng,
            (select count(*)::int from public.route_stops s where s.route_id = r.id and s.kind = 'pickup') pickups,
            (select coalesce(sum(d.quoted_price_cents),0)::int from public.delivery_orders d where d.route_id = r.id and d.status <> 'cancelled') revenue_cents,
            (select s.lat from public.route_stops s where s.route_id = r.id order by seq limit 1) first_lat,
            (select s.lng from public.route_stops s where s.route_id = r.id order by seq limit 1) first_lng,
            (select coalesce(sum(d.package_count),0)::int from public.delivery_orders d where d.route_id = r.id) parcels,
            (select coalesce(sum(coalesce(d.weight_grams,1000)),0)::int from public.delivery_orders d where d.route_id = r.id) weight
       from public.routes r where r.id = $1`, [routeId]);
  if (!r) throw new Error("route not found");
  const cands = await q<{ user_id: string; ineligibility: string[]; home_lat: string | null; home_lng: string | null; service_radius_miles: string;
    capacity_parcels: number; max_weight_grams: number; vehicle_cost_cents_per_mile: number | null; available: boolean; assignments_today: number; is_founder: boolean }>(
    "select * from public.courier_candidates($1)", [routeId]);
  const couriers: CourierCandidate[] = cands.map((c) => ({ userId: c.user_id, ineligibility: c.ineligibility,
    home: c.home_lat && c.home_lng ? { lat: Number(c.home_lat), lng: Number(c.home_lng) } : null, serviceRadiusMiles: Number(c.service_radius_miles),
    capacityParcels: c.capacity_parcels, maxWeightGrams: c.max_weight_grams, vehicleCostCentsPerMile: c.vehicle_cost_cents_per_mile,
    available: c.available, assignmentsToday: c.assignments_today, isFounder: c.is_founder }));
  const ranked = rankCouriers({ id: routeId, firstStop: { lat: Number(r.first_lat), lng: Number(r.first_lng) }, routeMiles: Number(r.total_miles),
    routeMinutes: r.est_minutes, revenueCents: r.revenue_cents, variableCostsCents: r.variable_costs_cents, parcels: r.parcels, weightGrams: r.weight,
    lastStop: r.last_lat ? { lat: Number(r.last_lat), lng: Number(r.last_lng) } : undefined, pickups: r.pickups },
    couriers, r.rescue ? { ...compensation.params, max_unpaid_repositioning_miles: 2 * compensation.params.max_unpaid_repositioning_miles, min_platform_contribution_cents: -1000000, min_platform_contribution_bps: -1000000 } : compensation.params, pricing.params.avg_speed_mph, pricing.params.detour_factor_bps);
  // B74: the database is the single source of the floors (stop-sequence miles, DB drive-time floor); never offer below its
  // closed-form minimum. Pay can only go up here.
  for (const x of ranked) {
    if (!x.eligible || x.payCents === null) continue;
    const [{ e } = { e: null }] = await q<{ e: { metrics: { min_floor_pay_cents?: number } } }>("select public.preview_offer_economics($1, $2, $3) e", [routeId, x.userId, x.payCents]);
    const floor = e?.metrics.min_floor_pay_cents;
    if (floor !== undefined && floor > x.payCents) x.payCents = floor;
  }
  return ranked;
}

/** B23 quality record (pay basis only ever grows). Shared by planning, capacity dispatch and the B75 stale refresh. */
export async function recordRouteQuality(q: Q, routeId: string, est: RouteEstimate) {
  await q("select public.record_route_quality($1, $2)", [routeId, JSON.stringify({ distance_quality: est.distanceQuality, duration_quality: est.durationQuality,
    distance_miles: est.distanceMiles, duration_minutes: est.durationMinutes, source: est.source, computed_at: est.computedAt, provider_status: est.providerStatus,
    uncertainty_pct: est.uncertaintyPct, period: est.period, ...(est.fallbackReason ? { fallback_reason: est.fallbackReason } : {}) })]);
}

export interface RoutingConfidence {
  status: "ok" | "hold"; reasons: string[]; stale: boolean; recorded: boolean; quality: string; source: string; computed_at: string | null;
  age_minutes: number | null; uncertainty_pct: number; max_uncertainty_pct: number; max_age_minutes: number; pay_basis_miles: number;
  pay_basis_upper_miles: number; basis_rule: string; refreshed?: boolean;
}

/**
 * B75 (L2/L28): the routing-confidence gate before any offer. A stale estimate is re-measured once with the configured
 * adapter (OSRM_URL if set, else approximate; no new provider cost) and re-checked; a remaining hold is reported
 * (audited, emitted once per hour) and the route stays planned. The DB trigger enforces the same rule on every offer path.
 */
export async function ensureRoutingConfidence(q: Q, routeId: string, routing?: RoutingProvider): Promise<RoutingConfidence> {
  const read = async () => {
    const [row] = await q<{ c: RoutingConfidence }>("select public.routing_confidence($1) c", [routeId]);
    if (!row) throw new Error("routing confidence unavailable");
    return row.c;
  };
  let c = await read();
  if (c.status === "hold" && c.stale) {
    const stops = await q<{ lat: string; lng: string }>("select lat, lng from public.route_stops where route_id = $1 order by seq", [routeId]);
    if (stops.length >= 2) {
      const provider = routing ?? routingFromEnv(process.env, (await loadPolicies(q)).pricing.params.detour_factor_bps);
      await recordRouteQuality(q, routeId, await provider.route(stops.map((x) => ({ lat: Number(x.lat), lng: Number(x.lng) })), new Date()));
      c = { ...(await read()), refreshed: true };
    }
  }
  if (c.status === "hold") await q("select public.report_routing_hold($1)", [routeId]);
  return c;
}

/** Couriers who declined this route or still have an open offer for it. An expired offer is not a no. */
export const alreadyAsked = async (q: Q, routeId: string) =>
  (await q<{ u: string }>("select distinct courier_user_id::text u from public.route_offers where route_id = $1 and status in ('open','rejected')", [routeId])).map((x) => x.u);

export async function dispatchRoute(q: Q, routeId: string, topN = 2, expiresMinutes = 10, opts: { routing?: RoutingProvider; skip?: string[] } = {}) {
  const offers: { courier: string; offerId: string; payCents: number }[] = [];
  const routingConfidence = await ensureRoutingConfidence(q, routeId, opts.routing);
  if (routingConfidence.status === "hold") return { ranked: [], offers, economics: null, routingConfidence };
  const ranked = (await rankRoute(q, routeId)).map((x) => (opts.skip?.includes(x.userId) ? { ...x, eligible: false, exclusions: [...x.exclusions, "already asked for this route"] } : x));
  // B24: revalidate on live revenue at the lowest floor-safe pay before any offer; deferred/rejected routes are not offered.
  const eligible = ranked.filter((x) => x.eligible);
  const bestPay = eligible.length ? Math.min(...eligible.map((x) => x.payCents!)) : null;
  // B64: nobody eligible is a capacity shortage (PULSE); reported once per route per hour, the route stays unoffered
  if (!eligible.length) await q("select public.report_capacity_shortage($1, $2)", [routeId, JSON.stringify({ candidates: ranked.length,
    reasons: [...new Set(ranked.flatMap((x) => x.exclusions))].slice(0, 10) })]);
  const [{ economics } = { economics: null }] = await q<{ economics: RouteEconomicDecision }>(
    "select public.revalidate_route_economics($1, $2) economics", [routeId, bestPay]);
  if (!economics || economics.status !== "approved") return { ranked, offers, economics, routingConfidence };
  for (const c of eligible.slice(0, topN)) {
    const [{ id } = { id: "" }] = await q<{ id: string }>("select public.create_route_offer($1, $2, $3, $4)::text id", [routeId, c.userId, c.payCents, expiresMinutes]);
    offers.push({ courier: c.userId, offerId: id, payCents: c.payCents! });
  }
  return { ranked, offers, economics, routingConfidence };
}
