import { withService } from "../db";
import { geocoderFromEnv, type Geocoder } from "../adapters/routing";
import { quoteDraftOrder } from "./operations";

/** Look one address up. The result must be in the ZIP the person typed: a confident hit elsewhere is a wrong price. */
export async function locateAddress(address: string, zip: string, geocoder: Geocoder) {
  const hit = await geocoder.geocode(`${address}, ${zip}`);
  return hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng) && hit.postalCode === zip ? { lat: hit.lat, lng: hit.lng } : null;
}

interface Row { status: string; pickup_address: string; pickup_postal_code: string; pickup_ok: boolean; dropoff_address: string; dropoff_postal_code: string; dropoff_ok: boolean }

/** Price a draft, first looking up coordinates it lacks. The lookup runs between transactions, so no connection waits on it. */
export async function locateAndQuote(actor: string, orderId: string, geocoder: Geocoder | null = geocoderFromEnv()) {
  const [o] = await withService(actor, (q) => q<Row>(`select status, pickup_address, pickup_postal_code, pickup_lat is not null and pickup_lng is not null pickup_ok,
      dropoff_address, dropoff_postal_code, dropoff_lat is not null and dropoff_lng is not null dropoff_ok from public.delivery_orders where id = $1`, [orderId]));
  if (o?.status === "draft" && geocoder && !(o.pickup_ok && o.dropoff_ok)) {
    const [p, d] = await Promise.all([
      o.pickup_ok ? null : locateAddress(o.pickup_address, o.pickup_postal_code, geocoder),
      o.dropoff_ok ? null : locateAddress(o.dropoff_address, o.dropoff_postal_code, geocoder)]);
    if (p || d) await withService(actor, (q) => q("select public.fill_draft_coordinates($1, $2, $3, $4, $5, $6)",
      [orderId, p?.lat ?? null, p?.lng ?? null, d?.lat ?? null, d?.lng ?? null, geocoder.id]));
    const lost = [!o.pickup_ok && !p && "pickup", !o.dropoff_ok && !d && "drop-off"].filter(Boolean);
    if (lost.length) throw new Error(`the ${lost.join(" and ")} address could not be found in its ZIP code. Press Quote to try again, or cancel this draft and correct the address`);
  }
  return withService(actor, (q) => quoteDraftOrder(q, orderId));
}
