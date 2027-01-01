import { withService, type Q } from "../db";
import { log } from "../log";
import { dispatchRoute } from "./operations";

/** B132: offer a rescue route to the three best couriers who have not said no. Same ranking and pay floors as any route. */
export async function offerRescue(q: Q, routeId: string) {
  const no = (await q<{ u: string }>("select distinct courier_user_id::text u from public.route_offers where route_id = $1 and status = 'rejected' union select from_courier::text from public.route_rescues where new_route_id = $1", [routeId])).map((x) => x.u);
  return (await dispatchRoute(q, routeId, 3, 10, { skip: no })).offers.length;
}

/** Worker step: a person started the rescue, so the parcels keep being offered until somebody collects them. */
export async function keepOfferingRescues() {
  const due = await withService(null, (q) => q<{ id: string }>(
    "select r.id::text from public.route_rescues x join public.routes r on r.id = x.new_route_id where x.status = 'waiting' and r.status in ('planned','offered') and not exists (select 1 from public.route_offers o where o.route_id = r.id and o.status = 'open') limit 5"));
  let offered = 0;
  for (const r of due) {
    try { offered += await withService(null, (q) => offerRescue(q, r.id)); } catch (e) { log.warn("rescue not offered", { route: r.id, error: (e as Error).message }); }
  }
  return { waiting: due.length, offered };
}
