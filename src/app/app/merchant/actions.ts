"use server";
import { createHash } from "node:crypto";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { quoteDraftOrder } from "@/server/services/operations";
import { validateOrderCsv } from "@/domains/orders/csv";
import { chicagoLocalToIso } from "@/lib/time";

const P = "/app/merchant";

function orderPayload(f: FormData) {
  return {
    merchant_reference: str(f, "merchant_reference") || null,
    pickup_address: str(f, "pickup_address"), pickup_postal_code: str(f, "pickup_postal_code"), pickup_lat: num(f, "pickup_lat"), pickup_lng: num(f, "pickup_lng"),
    dropoff_address: str(f, "dropoff_address"), dropoff_postal_code: str(f, "dropoff_postal_code"), dropoff_lat: num(f, "dropoff_lat"), dropoff_lng: num(f, "dropoff_lng"),
    recipient_name: str(f, "recipient_name"), recipient_phone: str(f, "recipient_phone"), package_count: num(f, "package_count") ?? 1, weight_grams: num(f, "weight_grams"),
    service_level: str(f, "service_level") || "standard", dropoff_instructions: str(f, "dropoff_instructions") || null,
    window_start: str(f, "window_start") ? chicagoLocalToIso(str(f, "window_start")) : null,
    window_end: str(f, "window_end") ? chicagoLocalToIso(str(f, "window_end")) : null,
  };
}

/** Quote via the trusted service path, only after RLS confirms the user can see the order. */
async function quoteVisible(orderId: string) {
  const sub = await asUser(async (q, s) => {
    const r = await q("select 1 from public.delivery_orders where id = $1", [orderId]);
    if (!r.length) throw new Error("Order not found.");
    return s.sub;
  });
  return withService(sub, (q) => quoteDraftOrder(q, orderId));
}

export async function createOrder(f: FormData) {
  return act(P, async () => {
    const org = str(f, "org"), key = str(f, "idem");
    const id = await asUser(async (q) => (await q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [org, JSON.stringify(orderPayload(f)), key]))[0]!.id);
    try {
      const qt = await quoteVisible(id);
      return qt.economically_viable ? `Order ${id.slice(0, 8)} quoted at $${(qt.price_cents / 100).toFixed(2)}. Confirm it to book.`
        : `Order ${id.slice(0, 8)} quoted but held: ${qt.reasons.join("; ")}`;
    } catch (e) {
      return `Order ${id.slice(0, 8)} saved as draft — not priced: ${(e as Error).message}`;
    }
  });
}

export async function requote(f: FormData) {
  return act(P, async () => { const qt = await quoteVisible(str(f, "order")); return `Quoted $${(qt.price_cents / 100).toFixed(2)}`; });
}

export async function transition(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), str(f, "to"), str(f, "reason") || null]));
    return `Order moved to ${str(f, "to").replaceAll("_", " ")}.`;
  });
}

export async function trackingLink(f: FormData) {
  return act(P, async () => {
    const token = await asUser(async (q) => (await q<{ t: string }>("select public.create_tracking_link($1, 72) t", [str(f, "order")]))[0]!.t);
    return `Tracking link (shown once, valid 72h): /track/${token}`;
  });
}

export async function importCsv(f: FormData) {
  return act(P, async () => {
    const file = f.get("file");
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose a CSV file.");
    if (file.size > 1_000_000) throw new Error("CSV must be under 1 MB.");
    const text = await file.text();
    const res = validateOrderCsv(text);
    if (res.errors.length) throw new Error(`Nothing imported. ${res.errors.slice(0, 5).map((e) => `row ${e.row}: ${e.message}`).join(" | ")}`);
    const batchKey = "csv-" + createHash("sha256").update(text).digest("hex").slice(0, 32); // same file twice = same batch (idempotent)
    const ids = await asUser(async (q) => (await q<{ ids: string[] }>("select public.create_orders_batch($1, $2, $3)::text[] ids", [str(f, "org"), JSON.stringify(res.rows), batchKey]))[0]!.ids);
    let quoted = 0;
    for (const id of ids) { try { await quoteVisible(id); quoted++; } catch { /* stays draft with visible status */ } }
    return `Imported ${ids.length} order(s); ${quoted} quoted.`;
  });
}
