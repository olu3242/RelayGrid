import { withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";

export const U = { ops: "00000000-0000-0000-0000-0000000000f2", alamo: "00000000-0000-0000-0000-0000000000a2", courier: "00000000-0000-0000-0000-0000000000e1", courier2: "00000000-0000-0000-0000-0000000000e2" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", TERRITORY = "20000000-0000-0000-0000-000000000001";
export const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);

/** An order created, quoted and ready for pickup, through the same services the UI uses. */
export async function readyOrder(ref: string, parcels = 1) {
  const payload = { pickup_address: `${ref} 300 Alamo Plaza`, pickup_postal_code: "78205", pickup_lat: 29.4252, pickup_lng: -98.4946, dropoff_address: `${ref} 6000 Broadway`,
    dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651, recipient_name: "Synthetic", recipient_phone: "+1 210 555 0100", package_count: parcels, weight_grams: 1500, merchant_reference: ref };
  const [{ id }] = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload), `idem-${ref}`]))) as [{ id: string }];
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  return id;
}

/** An order created, quoted, planned and accepted by `courier` through the same services the UI uses. */
export async function assignedOrder(ref: string, courier = U.courier, inHours = 1, parcels = 1) {
  const id = await readyOrder(ref, parcels);
  const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + inHours * 3600e3)));
  const { offers } = await withService(U.ops, (q) => dispatchRoute(q, plan.created[0]!.routeId, 3));
  await as(courier)((q) => q("select public.accept_offer($1)", [offers.find((o) => o.courier === courier)!.offerId]));
  return id;
}
