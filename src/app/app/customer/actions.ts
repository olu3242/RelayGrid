"use server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { chicagoLocalToIso } from "@/lib/time";
import { locateAndQuote } from "@/server/services/locate";

const P = "/app/customer";
const chosen = (f: FormData) => { const [s, e] = str(f, "free_time").split("/"); return s && e ? { window_start: chicagoLocalToIso(s), window_end: chicagoLocalToIso(e) } : {}; };

export async function createCustomerOrder(f: FormData) {
  return act(P, async () => {
    const { id, sub } = await asUser(async (q, s) => ({ sub: s.sub, id: (await q<{ id: string }>("select public.create_customer_order($1, $2)::text id", [JSON.stringify({
      pickup_address: str(f, "pickup_address"), pickup_postal_code: str(f, "pickup_postal_code"), pickup_lat: num(f, "pickup_lat"), pickup_lng: num(f, "pickup_lng"),
      dropoff_address: str(f, "dropoff_address"), dropoff_postal_code: str(f, "dropoff_postal_code"), dropoff_lat: num(f, "dropoff_lat"), dropoff_lng: num(f, "dropoff_lng"),
      recipient_name: str(f, "recipient_name"), recipient_phone: str(f, "recipient_phone"), package_count: 1, dropoff_instructions: str(f, "dropoff_instructions") || null, ...chosen(f),
    }), str(f, "idem")]))[0]!.id }));
    try {
      const qt = await locateAndQuote(sub, id);
      return `Quoted ${(qt.price_cents / 100).toFixed(2)} USD. Online payment is not enabled during the pilot; operations will confirm with you.`;
    } catch (e) {
      return `Request saved (${id.slice(0, 8)}) but not priced: ${(e as Error).message}`;
    }
  });
}

export async function saveAddress(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.save_customer_address($1)", [JSON.stringify({ label: str(f, "label"), address: str(f, "address"), postal_code: str(f, "postal_code") })]));
    return "Address saved.";
  });
}

/** B58: the customer's own cancellation and dispute, through the same state machine (actor = customer). */
export async function customerTransition(f: FormData) {
  return act(P, async () => {
    const to = str(f, "to"), reason = str(f, "reason");
    if (!["cancelled", "disputed"].includes(to)) throw new Error("Not a customer action.");
    if (to === "disputed" && reason.length < 10) throw new Error("Describe the problem (at least 10 characters).");
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), to, reason || "customer cancelled"]));
    return to === "cancelled" ? "Delivery cancelled." : "Issue reported. Operations and finance review it; any refund is decided by a person.";
  });
}

export async function savePreferences(f: FormData) {
  return act(P, async () => {
    const consents = { email: f.get("email") === "on", sms: f.get("sms") === "on" };
    const from = str(f, "quiet_from"), until = str(f, "quiet_until");
    await asUser((q) => q("select public.set_notification_preferences($1, $2)", [JSON.stringify(consents), from && until ? JSON.stringify({ start: from, end: until }) : null]));
    return "Notification preferences saved. SMS is sent only with this consent, and only when a provider is connected.";
  });
}

export async function deleteAddress(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.delete_customer_address($1)", [str(f, "id")])); return "Address removed."; });
}

// B82: support requests; replies arrive in-app (external channels are capture-only)
export async function openSupport(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.open_support_request($1, $2, $3)", [str(f, "order") || null, str(f, "category"), str(f, "message")]));
    return "Request sent. Support replies here in the app.";
  });
}
export async function closeSupport(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.close_support_request($1)", [str(f, "id")]));
    return "Request closed.";
  });
}
