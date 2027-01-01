import { ApproximateTravel } from "@/domains/geo";
import { attributableReturnMiles, courierFloorPay, courierFormulaPay, minContribution, offerRemediation, variableCosts, type OfferRemediationStep } from "@/domains/pricing/engine";
import { CAPACITY_DEFAULT, DENSITY_DEFAULT, ON_TIME_DEFAULT, planCapacityAware, type CourierState, type PendingOrder } from "@/domains/dispatch/capacity-aware";
import type { RoutePlan } from "@/domains/routing/optimizer";
import type { Q } from "../db";
import { routingFromEnv, type RoutingProvider } from "../adapters/routing";
import { askForAdditions } from "./route-additions";
import { ensureRoutingConfidence, loadPolicies, rankRoute, recordRouteQuality, type RouteEconomicDecision } from "./operations";

/**
 * B73: capacity-aware planning for one territory, run by operations or by the worker on a replan request.
 * Steps: release capacity-planned routes that were never held or offered (their orders return to the pool); plan with the
 * pure engine against predicted courier free time and position; persist each route (create_route_plan), hold its courier
 * (hold_courier_for_route, race-safe), then offer it to that courier only, through the unchanged eligibility ranking, pay
 * floors and economics gate. A route that fails any of these is cancelled, so its orders are replanned, never stranded.
 * B127: with its switch on, a waiting order is first offered to a courier whose accepted route has not started (route-additions.ts).
 */
export interface CapacityRunResult {
  released: number; created: number; offered: number; refused: { route: string; reason: string; remediation: OfferRemediationStep[] }[];
  carried: Record<string, number>; escalations: { orderId: string; reason: string; ageMinutes: number }[]; freeCouriers: number;
  asked: number;                                                  // B127: orders a courier is asked to add to an accepted route
  needsPerson: { orders: number; reason: string }[];               // B110: viable, but outside the automatic limits
}

export async function planCapacityAwareTerritory(q: Q, territoryId: string, now = new Date(), opts: { routing?: RoutingProvider; automatic?: boolean } = {}): Promise<CapacityRunResult> {
  const { pricing, compensation } = await loadPolicies(q);
  const p = pricing.params, c = compensation.params;
  const travel = new ApproximateTravel(p.detour_factor_bps, p.avg_speed_mph);
  await q("select set_config('app.replan_suppress', 'on', true)");   // transaction-local: the planner's own changes are not events
  const stale = await q<{ id: string }>(
    `select r.id::text id from public.routes r where r.territory_id = $1 and r.status = 'planned' and r.courier_user_id is null and r.plan->>'engine' = 'capacity'
        and not exists (select 1 from public.dispatch_holds h where h.route_id = r.id and h.status = 'active' and h.expires_at > now())
        and not exists (select 1 from public.route_offers o where o.route_id = r.id and o.status = 'open')`, [territoryId]);
  for (const r of stale) await q("select public.cancel_route_plan($1, 'released for capacity-aware replanning')", [r.id]);

  const rows = await q<{ id: string; organization_id: string; pickup_lat: string; pickup_lng: string; dropoff_lat: string; dropoff_lng: string; window_start: Date | null;
    window_end: Date | null; package_count: number; weight_grams: number | null; quoted_price_cents: number; created_at: Date; ready_at: Date | null; late: boolean }>(
    `select id, organization_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, window_start, window_end, package_count, weight_grams,
            coalesce(quoted_price_cents, 0) quoted_price_cents, created_at, (select y.ready_at from public.pickup_readiness y where y.order_id = delivery_orders.id) ready_at,
            exists (select 1 from public.late_risks l where l.order_id = delivery_orders.id and l.cleared_at is null) late
       from public.delivery_orders where status = 'ready_for_pickup' and territory_id = $1 and route_id is null
        and not exists (select 1 from public.route_additions a where a.order_id = delivery_orders.id and a.status = 'open')
        and pickup_lat is not null and dropoff_lat is not null order by id`, [territoryId]);
  let orders: PendingOrder[] = rows.map((r) => ({ id: r.id, merchantId: r.organization_id, pickup: { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) },
    dropoff: { lat: Number(r.dropoff_lat), lng: Number(r.dropoff_lng) }, windowStart: r.window_start, windowEnd: r.window_end, packages: r.package_count,
    weightGrams: r.weight_grams ?? 1000, revenueCents: r.quoted_price_cents, readyAt: r.ready_at && r.ready_at > now ? r.ready_at : now, createdAt: r.created_at, late: r.late }));
  const blocked = async (pay: number) => (opts.automatic ? (await q<{ b: string | null }>("select public.auto_dispatch_check($1) b", [pay]))[0]!.b : null);
  const asked = await askForAdditions(q, territoryId, orders, now, travel, p, c, blocked);
  orders = orders.filter((o) => !asked.some((a) => a.order === o.id));
  const states = await q<{ user_id: string; lat: string; lng: string; free_at: Date; shift_end: Date; capacity_parcels: number; max_weight_grams: number; held: boolean }>(
    "select user_id::text, lat, lng, free_at, shift_end, capacity_parcels, max_weight_grams, held from public.dispatch_courier_states()");
  const couriers: CourierState[] = states.map((s) => ({ id: s.user_id, at: { lat: Number(s.lat), lng: Number(s.lng) }, freeAt: s.free_at, shiftEnd: s.shift_end,
    capacityParcels: s.capacity_parcels, maxWeightGrams: s.max_weight_grams, reserved: s.held }));

  const byId = new Map(orders.map((o) => [o.id, o]));
  const payFor = (plan: RoutePlan, from: CourierState) => {
    const dh = Math.max(plan.deadheadMiles, c.max_unpaid_repositioning_miles);   // conservative, as the wave planner
    const miles = dh + plan.loadedMiles, minutes = plan.estMinutes + Math.ceil(travel.minutes(from.at, plan.stops[0]!.at));
    // B74: expected merchant waiting and the attributable return (bounded as the quote: loaded + repositioning)
    const wait = plan.stops.filter((s) => s.kind === "pickup").length * (c.expected_wait_minutes_per_pickup ?? 0);
    const retMiles = attributableReturnMiles(plan.loadedMiles + dh, c);
    const ret = { miles: retMiles, minutes: Math.ceil((retMiles / p.avg_speed_mph) * 60) };
    return Math.max(courierFormulaPay(miles, minutes, Math.max(0, plan.stops.length - 2), c), courierFloorPay(miles, minutes + wait, c.default_vehicle_cost_cents_per_mile, c, ret));
  };
  // B117: the last safe moment for a promised order: the smaller margin applies, never a loss. The database checks the same (min_margin).
  const economics = (plan: RoutePlan, k: CourierState, atRisk = false) => {
    const prices = plan.orderIds.map((id) => byId.get(id)!.revenueCents), revenue = prices.reduce((a, b) => a + b, 0);
    const variable = prices.reduce((a, x) => a + variableCosts(x, p).total, 0), pay = payFor(plan, k);
    return { pay, variable, ok: revenue - pay - variable >= (atRisk ? 0 : minContribution(revenue, c)) };
  };
  const [on = { dense: false, late: false, risk: 30 }] = await q<{ dense: boolean; late: boolean; risk: number }>(   // B109, B117
    "select app_private.switch_on('denser_routes') dense, app_private.switch_on('late_control') late, (app_private.setting('promise')->>'risk_minutes')::int risk");
  const plan = planCapacityAware(orders, couriers, [], { ...CAPACITY_DEFAULT, now, ...(on.dense ? { density: DENSITY_DEFAULT } : {}), ...(on.late ? { onTime: { ...ON_TIME_DEFAULT, riskMinutes: on.risk } } : {}) }, travel, (rp, k, atRisk) => economics(rp, k, atRisk).ok);

  const routing = opts.routing ?? routingFromEnv(process.env, p.detour_factor_bps);
  const result: CapacityRunResult = { released: stale.length, created: 0, offered: 0, refused: [], carried: {}, escalations: plan.escalations, freeCouriers: plan.freeCouriers, asked: asked.length, needsPerson: [] };
  for (const x of plan.carried) result.carried[x.reason] = (result.carried[x.reason] ?? 0) + 1;
  for (const r of plan.routes) {
    const k = couriers.find((x) => x.id === r.courierId)!;
    const e = economics(r.plan, k);
    const stop = await blocked(e.pay);
    if (stop) { result.needsPerson.push({ orders: r.orderIds.length, reason: stop }); continue; }
    const [{ id } = { id: "" }] = await q<{ id: string }>("select public.create_route_plan($1)::text id", [JSON.stringify({
      planned_start: r.start.toISOString(), est_minutes: r.plan.estMinutes, target_courier_pay_cents: e.pay, distance_source: r.plan.distanceSource,
      declared_miles: r.plan.loadedMiles, variable_costs_cents: e.variable,
      plan: { engine: "capacity", explanation: r.explanation, held_courier: r.courierId, deadhead_miles: r.plan.deadheadMiles, violations: r.plan.violations },
      stops: r.plan.stops.map((s) => ({ order_id: s.orderId, kind: s.kind, planned_eta: s.eta.toISOString() })),
    })]);
    result.created++;
    await recordRouteQuality(q, id, await routing.route(r.plan.stops.map((s) => s.at), r.start));
    const refuse = async (reason: string) => { result.refused.push({ route: id, reason, remediation: offerRemediation([reason], { compatibleOrders: plan.carried.length }) }); await q("select public.cancel_route_plan($1, $2)", [id, `capacity dispatch: ${reason}`.slice(0, 200)]); };
    // B75: hold uncertain routes where the pay basis cannot be protected (the route is cancelled back to planning input)
    const conf = await ensureRoutingConfidence(q, id, routing);
    if (conf.status === "hold") { await refuse(`routing confidence hold: ${conf.reasons.join("; ")}`); continue; }
    try {
      await q("select public.hold_courier_for_route($1, $2, null)", [id, r.courierId]);
    } catch (err) { await refuse(`hold refused (${(err as Error).message})`); continue; }
    // the unchanged ranking decides eligibility and the floor-safe pay for the held courier
    const ranked = await rankRoute(q, id);
    const mine = ranked.find((x) => x.userId === r.courierId);
    if (!mine?.eligible || mine.payCents === null) { await refuse(`held courier not eligible: ${mine?.exclusions.join(", ") ?? "not a candidate"}`); continue; }
    const [{ economics: dec } = { economics: null }] = await q<{ economics: RouteEconomicDecision }>("select public.revalidate_route_economics($1, $2) economics", [id, mine.payCents]);
    if (!dec || dec.status !== "approved") { await refuse(`economics ${dec?.status ?? "unknown"}: ${dec?.reasons.join("; ") ?? ""}`); continue; }
    const late = await blocked(mine.payCents);                      // the final pay can be higher than the plan's
    if (late) { await refuse(late); result.needsPerson.push({ orders: r.orderIds.length, reason: late }); continue; }
    await q("select public.create_route_offer($1, $2, $3, $4)", [id, r.courierId, mine.payCents, 10]);
    result.offered++;
  }
  return result;
}
