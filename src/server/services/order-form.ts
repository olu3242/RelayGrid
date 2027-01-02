import { num, str } from "../action";
import { asUser } from "../auth";
import { chicagoLocalToIso } from "@/lib/time";
import { locateAndQuote } from "./locate";

/** The order form, as the merchant page and the orders read from a message send it. */
/** B116: a chosen free time wins over typed times. */
export const freeTime = (f: FormData) => { const [s, e] = str(f, "free_time").split("/"); return s && e ? { start: chicagoLocalToIso(s), end: chicagoLocalToIso(e) } : null; };

export function orderPayload(f: FormData) {
  return {
    merchant_reference: str(f, "merchant_reference") || null,
    pickup_address: str(f, "pickup_address"), pickup_postal_code: str(f, "pickup_postal_code"), pickup_lat: num(f, "pickup_lat"), pickup_lng: num(f, "pickup_lng"),
    dropoff_address: str(f, "dropoff_address"), dropoff_postal_code: str(f, "dropoff_postal_code"), dropoff_lat: num(f, "dropoff_lat"), dropoff_lng: num(f, "dropoff_lng"),
    recipient_name: str(f, "recipient_name"), recipient_phone: str(f, "recipient_phone"), package_count: num(f, "package_count") ?? 1, weight_grams: num(f, "weight_grams"),
    service_level: str(f, "service_level") || "standard", dropoff_instructions: str(f, "dropoff_instructions") || null,
    pickup_instructions: str(f, "pickup_instructions") || null,
    ...(f.get("pin") === "on" ? { proof_policy: { photo: true, signature: false, pin: true } } : {}),
    window_start: str(f, "window_start") ? chicagoLocalToIso(str(f, "window_start")) : null,
    window_end: str(f, "window_end") ? chicagoLocalToIso(str(f, "window_end")) : null,
    ...(freeTime(f) ? { window_start: freeTime(f)!.start, window_end: freeTime(f)!.end } : {}),
  };
}

/** Quote via the trusted service path, only after RLS confirms the user can see the order. */
export async function quoteVisible(orderId: string) {
  const sub = await asUser(async (q, s) => {
    const r = await q("select 1 from public.delivery_orders where id = $1", [orderId]);
    if (!r.length) throw new Error("Order not found.");
    return s.sub;
  });
  return locateAndQuote(sub, orderId);
}
