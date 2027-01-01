import { CAPACITY_DEFAULT, planCapacityAware, type OpenRoute, type PendingOrder } from "@/domains/dispatch/capacity-aware";
import type { Visit } from "@/domains/routing/optimizer";
import type { ApproximateTravel } from "@/domains/geo";
import { courierFormulaPay, minContribution, variableCosts } from "@/domains/pricing/engine";
import type { CourierCompensationParams, MerchantPricingParams } from "@/domains/pricing/policy";
import type { Q } from "../db";

/**
 * B127: a waiting order may join a route that a courier has accepted and not started. At most one order per route is asked for at
 * a time. The courier sees the extra pay, miles and minutes and says yes or no; until then nothing changes, and a no costs nothing.
 * The database tries the addition on the real route first and refuses it when a time, a pay floor or the margin does not hold.
 */
export async function askForAdditions(q: Q, territoryId: string, orders: PendingOrder[], now: Date, travel: ApproximateTravel,
                                      p: MerchantPricingParams, c: CourierCompensationParams, mayAsk: (payCents: number) => Promise<string | null>) {
  const routes = await q<{ id: string; planned_start: Date; engine: string | null; pay: number; cap: number; weight: number; lat: string | null; lng: string | null; until: Date | null;
    stops: { order_id: string; kind: Visit["kind"]; merchant: string; plat: number; plng: number; dlat: number; dlng: number; ws: string | null; we: string | null; n: number; w: number; cents: number }[] }>(
    `select r.id::text, r.planned_start, r.plan->>'engine' engine, r.courier_pay_cents pay, k.capacity_parcels cap, k.max_weight_grams weight, k.home_lat lat, k.home_lng lng,
            least((select max(upper(a.during)) from public.courier_availability a where a.courier_user_id = r.courier_user_id and a.during @> r.planned_start),
                  (select min(lower(x.during)) from public.capacity_reservations x where x.courier_user_id = r.courier_user_id and x.route_id <> r.id and lower(x.during) > r.planned_start)) until,
            (select jsonb_agg(jsonb_build_object('order_id', s.order_id, 'kind', s.kind, 'merchant', o.organization_id, 'plat', o.pickup_lat, 'plng', o.pickup_lng, 'dlat', o.dropoff_lat, 'dlng', o.dropoff_lng,
                'ws', o.window_start, 'we', o.window_end, 'n', o.package_count, 'w', coalesce(o.weight_grams, 1000), 'cents', coalesce(o.quoted_price_cents, 0)) order by s.seq)
               from public.route_stops s join public.delivery_orders o on o.id = s.order_id where s.route_id = r.id) stops
       from public.routes r join public.courier_profiles k on k.user_id = r.courier_user_id
      where r.territory_id = $1 and r.status = 'assigned' and r.planned_start > now() + interval '2 minutes' and app_private.switch_on('route_additions')
        and not exists (select 1 from public.route_additions a where a.route_id = r.id and a.status = 'open')
        and not exists (select 1 from public.delivery_orders o where o.route_id = r.id and o.status <> 'assigned') order by r.planned_start, r.id`, [territoryId]);
  const asked: { route: string; order: string; payCents: number }[] = [];
  for (const r of routes) {
    const at = (lat: number, lng: number) => ({ lat: Number(lat), lng: Number(lng) });
    const members = [...new Map(r.stops.map((s) => [s.order_id, { id: s.order_id, merchantId: s.merchant, pickup: at(s.plat, s.plng), dropoff: at(s.dlat, s.dlng), windowStart: s.ws ? new Date(s.ws) : null,
      windowEnd: s.we ? new Date(s.we) : null, packages: s.n, weightGrams: s.w, revenueCents: s.cents }])).values()];
    const open: OpenRoute = { id: r.id, orders: members, visits: r.stops.map((s) => ({ orderId: s.order_id, kind: s.kind })), start: r.planned_start,
      startAt: r.engine === "capacity" && r.lat && r.lng ? { lat: Number(r.lat), lng: Number(r.lng) } : null, capacityParcels: r.cap, maxWeightGrams: r.weight, ...(r.until ? { endBy: r.until } : {}) };
    const waiting = orders.filter((o) => !asked.some((a) => a.order === o.id));
    for (let tries = 0; waiting.length && tries < 5; tries++) {
      const [ins] = planCapacityAware(waiting, [], [open], { ...CAPACITY_DEFAULT, now }, travel).insertions;
      if (!ins) break;
      const [o] = waiting.splice(waiting.findIndex((x) => x.id === ins.orderId), 1);
      const before = r.stops.slice(1).reduce((m, s, i) => m + travel.miles(stopAt(members, r.stops[i]!), stopAt(members, s)), 0);
      const extra = courierFormulaPay(Math.max(0, ins.plan.loadedMiles - before), Math.max(0, ins.addedMinutes), 2, { ...c, base_cents: 0 });
      const variable = variableCosts(o!.revenueCents, p).total;
      if (o!.revenueCents - extra - variable < minContribution(o!.revenueCents, c) || await mayAsk(r.pay + extra)) continue;   // it must earn its own margin
      const [{ x } = { x: { ok: false } }] = await q<{ x: { ok: boolean; pay_cents?: number } }>("select public.propose_route_addition($1, $2, $3, $4) x", [r.id, o!.id, JSON.stringify({
        planned_start: r.planned_start.toISOString(), est_minutes: ins.plan.estMinutes, added_variable_cents: variable,
        stops: ins.plan.stops.map((s) => ({ order_id: s.orderId, kind: s.kind, planned_eta: s.eta.toISOString() })) }), extra]);
      if (x.ok) { asked.push({ route: r.id, order: o!.id, payCents: x.pay_cents! }); break; }
    }
  }
  return asked;
}
const stopAt = (members: PendingLike[], s: { order_id: string; kind: Visit["kind"] }) => { const o = members.find((m) => m.id === s.order_id)!; return s.kind === "pickup" ? o.pickup : o.dropoff; };
type PendingLike = Pick<PendingOrder, "id" | "pickup" | "dropoff">;
