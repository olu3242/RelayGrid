import { withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";

/**
 * Shared flow steps for integration tests. Every step goes through the same RPCs and services the application uses
 * (create_order, quoteDraftOrder, planTerritory, dispatchRoute, accept_offer, transition_order, record_custody_event,
 * settle_order); nothing inserts downstream records directly.
 */
export const U = {
  hq: "00000000-0000-0000-0000-0000000000f1", ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3",
  alamo: "00000000-0000-0000-0000-0000000000a2", alamoOwner: "00000000-0000-0000-0000-0000000000a1", pearl: "00000000-0000-0000-0000-0000000000b1",
  customer: "00000000-0000-0000-0000-0000000000c1", eve: "00000000-0000-0000-0000-0000000000e1", ezra: "00000000-0000-0000-0000-0000000000e2",
} as const;
export const ORG = { alamo: "10000000-0000-0000-0000-00000000000a", pearl: "10000000-0000-0000-0000-00000000000b" } as const;
export const TERRITORY = "20000000-0000-0000-0000-000000000001";
export const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
export const svc = <T>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));

let seq = 0;
export const uniq = (p: string) => `${p}-${process.pid}-${++seq}`;
const PICKUP: Record<string, [number, number]> = { [ORG.alamo]: [29.4106, -98.4936], [ORG.pearl]: [29.4430, -98.4810] };

/** Merchant books, quotes, confirms and releases an order for pickup. Returns the order id. */
export async function bookReady(org: string, user: string, ref: string, drop: [number, number] = [29.4650, -98.4600]) {
  const body = { pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78210", pickup_lat: PICKUP[org]![0], pickup_lng: PICKUP[org]![1],
    dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: drop[0], dropoff_lng: drop[1],
    recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: ref };
  const id = (await as(user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [org, JSON.stringify(body), `idem-${ref}`])))[0]!.id;
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  return id;
}

/** Ops plans the territory and the first eligible courier accepts each route that contains one of `orders`. */
export async function planAndAssign(orders: string[], startInMinutes = 60) {
  await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + startInMinutes * 60000)));
  const rows = await svc<{ route_id: string }>("select distinct route_id::text from public.delivery_orders where id = any($1::uuid[])", [orders]);
  const out: { routeId: string; courier: string; payCents: number; orders: string[] }[] = [];
  for (const { route_id } of rows) {
    if (!route_id) throw new Error("order was not routed");
    const { offers, economics } = await withService(U.ops, (q) => dispatchRoute(q, route_id, 2));
    if (economics?.status !== "approved" || !offers[0]) throw new Error(`route not offered: ${JSON.stringify(economics)}`);
    await as(offers[0].courier)((q) => q("select public.accept_offer($1)", [offers[0]!.offerId]));
    const ids = (await svc<{ id: string }>("select id::text from public.delivery_orders where route_id = $1", [route_id])).map((r) => r.id);
    out.push({ routeId: route_id, courier: offers[0].courier, payCents: offers[0].payCents, orders: ids });
  }
  return out;
}

/** The assigned courier picks up and delivers every order on the route, with custody evidence. */
export async function runRoute(courier: string, orders: string[], org: (id: string) => string) {
  let n = 0;
  await as(courier)(async (q) => {
    for (const id of orders) {
      await q("select public.transition_order($1, 'arrived_pickup')", [id]);
      await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [id, uniq(`pk${++n}`)]);
      await q("select public.transition_order($1, 'picked_up')", [id]);
      await q("select public.transition_order($1, 'in_transit')", [id]);
    }
    for (const id of orders) {
      await q("select public.transition_order($1, 'arrived_dropoff')", [id]);
      await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [id, uniq(`dl${++n}`), "d".repeat(64), `evidence/${org(id)}/${id}/delivery.jpg`]);
      await q("select public.transition_order($1, 'delivered')", [id]);
    }
  });
}

/** Book, plan, assign and deliver one order end to end. */
export async function deliverOne(org: string = ORG.alamo, user: string = U.alamo, ref = uniq("FLOW")) {
  const id = await bookReady(org, user, ref);
  const [route] = await planAndAssign([id]);
  await runRoute(route!.courier, route!.orders, () => org);
  return { id, route: route! };
}
