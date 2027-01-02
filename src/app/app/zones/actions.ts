"use server";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/zones", cents = (f: FormData, k: string) => Math.round((num(f, k) ?? 0) * 100);

export async function addProposed() {
  return act(P, async () => { await asUser((q) => q("select public.add_proposed_zones()")); return "Four zones added as plans. None of them takes orders yet."; });
}
export async function saveZone(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.save_zone($1, $2)", [str(f, "zone") || null, JSON.stringify({ ...Object.fromEntries(["name", "zips", "focus", "opens", "closes"].map((k) => [k, str(f, k)])),
      ...Object.fromEntries(["phase", "max_miles", "max_orders_per_day", "goal_orders_per_day", "anchors_needed", "prospects_goal"].map((k) => [k, num(f, k)])), contribution_cents: cents(f, "contribution"), overhead_cents: cents(f, "overhead") })]));
    return `${str(f, "name")} saved.`;
  });
}
export async function saveQuote(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.record_zone_quote($1, $2, $3, $4, $5::date, $6)", [str(f, "zone"), str(f, "provider"), cents(f, "price"), num(f, "per_day"), str(f, "valid_until"), str(f, "note")]));
    return "Price saved.";
  });
}
export async function openZone(f: FormData) {
  return act(P, async () => {
    const paused = await asUser(async (q) => (await q<{ o: string[] }>("select public.open_zone($1, $2, $3) o", [str(f, "zone"), str(f, "reason"), str(f, "pause_others") === "yes"]))[0]!.o);
    return `${str(f, "name")} is open for orders.${paused.length ? ` Paused: ${paused.join(", ")}. Orders booked there are still delivered.` : ""}`;
  });
}
export async function pauseZone(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.pause_zone($1, $2)", [str(f, "zone"), str(f, "reason")])); return `${str(f, "name")} takes no new orders. Booked ones are still delivered.`; });
}
