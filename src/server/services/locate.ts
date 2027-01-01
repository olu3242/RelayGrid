import { withService, type Q } from "../db";
import { log } from "../log";
import { timeWords } from "@/lib/time";
import { geocoderFromEnv, type Geocoder } from "../adapters/routing";
import { quoteDraftOrder } from "./operations";

/** Look one address up. The result must be in the ZIP the person typed: a confident hit elsewhere is a wrong price. */
export async function locateAddress(address: string, zip: string, geocoder: Geocoder) {
  const hit = await geocoder.geocode(`${address}, ${zip}`);
  return hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng) && hit.postalCode === zip ? { lat: hit.lat, lng: hit.lng } : null;
}

interface Row { status: string; pickup_address: string; pickup_postal_code: string; pickup_ok: boolean; dropoff_address: string; dropoff_postal_code: string; dropoff_ok: boolean }

/** Price a draft, first looking up coordinates it lacks. The lookup runs between transactions, so no connection waits on it. */
export async function locateAndQuote(actor: string | null, orderId: string, geocoder: Geocoder | null = geocoderFromEnv()) {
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

/**
 * Book an order. Quotes last 30 minutes, so a merchant who comes back later is re-priced first: the same price books, a changed
 * one is shown and needs a second Confirm. Nobody is ever booked at a price they have not seen.
 */
export async function confirmAtSeenPrice(as: <T>(fn: (q: Q) => Promise<T>) => Promise<T>, actor: string, orderId: string): Promise<string> {
  const seen = await as(async (q) => {
    const [o] = await q<{ cents: number | null }>("select quoted_price_cents cents from public.delivery_orders where id = $1", [orderId]);
    if (!o) throw new Error("Order not found.");
    const [r] = await q<{ reopened: boolean }>("select public.reopen_expired_quote($1) reopened", [orderId]);
    return r!.reopened ? o.cents : null;
  });
  if (seen !== null) {
    const qt = await locateAndQuote(actor, orderId);
    if (!qt.economically_viable) return `The quote had expired. The new one is held: ${qt.reasons.join("; ")}`;
    if (qt.price_cents !== seen) return `The quote had expired. The new price is $${(qt.price_cents / 100).toFixed(2)} (was $${(seen / 100).toFixed(2)}). Press Confirm again to accept it.`;
  }
  const time = await as(async (q) => {
    const look = async () => (await q<{ s: Date | null; e: Date | null }>("select window_start s, window_end e from public.delivery_orders where id = $1", [orderId]))[0]!;
    const before = await look();
    await q("select public.transition_order($1, 'confirmed', null)", [orderId]);
    const after = await look();
    return !before.e && after.e ? timeWords(after.s ?? after.e, after.e) : null;   // B116: no time was asked for, one was promised
  });
  return `Order moved to confirmed.${time ? ` Delivery time: ${time}.` : ""}`;
}

/** Move a priced order to another time and book it. While prices depend on the time (B128) it is priced again first; a new price is shown and needs a Confirm. */
export async function moveAndConfirm(as: <T>(fn: (q: Q) => Promise<T>) => Promise<T>, actor: string, orderId: string, start: string, end: string, book = true): Promise<string> {
  const look = () => as(async (q) => (await q<{ status: string; cents: number | null }>("select status, quoted_price_cents cents from public.delivery_orders where id = $1", [orderId]))[0]);
  const before = await look();
  await as((q) => q("select public.move_order_time($1, $2, $3)", [orderId, start, end]));
  if ((await look())?.status === "draft") {
    const qt = await locateAndQuote(actor, orderId);
    if (!qt.economically_viable) return `Moved, but held: ${qt.reasons.join("; ")}`;
    if (qt.price_cents !== before?.cents) return `Moved. At this time the price is $${(qt.price_cents / 100).toFixed(2)} (was $${((before?.cents ?? 0) / 100).toFixed(2)}). Press Confirm to book it.`;
  }
  return book ? confirmAtSeenPrice(as, actor, orderId) : "Moved. Press Confirm to book it.";
}

/** B87 worker step: price the drafts that recurring schedules created. A failure is retried twice, then handed to the merchant. */
export async function priceRecurring(limit = 5, geocoder: Geocoder | null = geocoderFromEnv()) {
  const due = await withService(null, (q) => q<{ order_id: string; actor: string | null }>("select order_id::text, actor::text from public.claim_recurring_pricing($1)", [limit]));
  const out = { priced: 0, retry: 0, attention: 0 };
  for (const d of due) {
    let error: string | null = null;
    try { await locateAndQuote(d.actor, d.order_id, geocoder); } catch (e) { error = (e as Error).message; log.warn("recurring order not priced", { order: d.order_id, error }); }
    const [r] = await withService(null, (q) => q<{ s: string }>("select public.record_recurring_pricing($1, $2) s", [d.order_id, error]));
    if (r!.s === "priced") out.priced++; else if (r!.s === "attention") out.attention++; else if (r!.s === "pending") out.retry++;
  }
  return out;
}
