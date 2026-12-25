"use server";
import { createHash } from "node:crypto";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { locateAndQuote } from "@/server/services/locate";
import { inviteLink } from "@/server/invite";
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
  return locateAndQuote(sub, orderId);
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
    const until = Date.now() + 40_000;                       // a large file must not outlive the request; the rest stay drafts
    for (const id of ids) { if (Date.now() > until) break; try { await quoteVisible(id); quoted++; } catch { /* stays draft with visible status */ } }
    return `Imported ${ids.length} order(s); ${quoted} quoted.${quoted < ids.length ? " The rest are drafts: press Quote on each." : ""}`;
  });
}

/** B58: recurring deliveries. The worker tick generates each due order once (B67); here the merchant defines and pauses them. */
export async function saveRecurring(f: FormData) {
  return act(P, async () => {
    const days = f.getAll("days").map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    if (!days.length) throw new Error("Choose at least one weekday.");
    const t: Record<string, unknown> = orderPayload(f);
    delete t.window_start; delete t.window_end;               // windows come from the schedule's local times
    const id = await asUser(async (q) => (await q<{ id: string }>(
      "select public.upsert_recurring_schedule(null, $1, $2, $3, $4::int[], $5::time, $6::time, $7::date, $8::date, true)::text id",
      [str(f, "org"), str(f, "name"), JSON.stringify(t), days, str(f, "start"), str(f, "end"), str(f, "starts_on"), str(f, "ends_on") || null]))[0]!.id);
    return `Recurring schedule ${id.slice(0, 8)} saved. Orders are created automatically on each scheduled day and quoted like any other order.`;
  });
}

export async function pauseRecurring(f: FormData) {
  return act(P, async () => {
    const resume = str(f, "op") === "resume";
    const from = resume ? null : str(f, "from");
    if (!resume && !/^\d{4}-\d{2}-\d{2}$/.test(from ?? "")) throw new Error("Choose the first paused date.");
    // the database treats an empty start as "resume", so the two intents are separate commands here
    await asUser((q) => q("select public.pause_recurring_schedule($1, $2::date, $3::date, $4)", [str(f, "id"), from, resume ? null : str(f, "until") || null, str(f, "reason") || (resume ? "resumed by merchant" : "")]));
    return resume ? "Schedule resumed; generation continues from the next scheduled day." : `Schedule paused from ${from}${str(f, "until") ? ` until ${str(f, "until")}` : " until resumed"}; no orders are generated while paused.`;
  });
}

/** B58: authorized users. The invitation token is shown once; the invitee accepts it while signed in with the invited email. */
export async function invite(f: FormData) {
  return act(P, async () => {
    const role = str(f, "role");
    if (!["admin", "dispatcher", "finance", "viewer"].includes(role)) throw new Error("Choose a role.");
    const token = await asUser(async (q) => (await q<{ t: string }>("select public.create_invitation($1, $2, $3, 7) t", [str(f, "org"), str(f, "email"), role]))[0]!.t);
    return `Invitation created (valid 7 days). No email is sent; give them this link: ${inviteLink(token)}`;
  });
}

export async function revokeInvite(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.revoke_invitation($1)", [str(f, "id")])); return "Invitation revoked."; });
}

/** B72: role changes and removal. The database refuses removing or demoting the last owner and owner grants by non-owners. */
export async function memberControl(f: FormData) {
  return act(P, async () => {
    const org = str(f, "org"), user = str(f, "user");
    if (str(f, "op") === "remove") {
      await asUser((q) => q("select public.remove_member($1, $2)", [org, user]));
      return "Member removed.";
    }
    const role = str(f, "role");
    if (!["owner", "admin", "dispatcher", "finance", "viewer"].includes(role)) throw new Error("Choose a role.");
    await asUser((q) => q("select public.set_member_role($1, $2, $3)", [org, user, role]));
    return `Role changed to ${role}.`;
  });
}

// B82: pausing the merchant contract skips recurring generation for the dates (recorded per date)
export async function contractPause(f: FormData) {
  return act(P, async () => {
    if (str(f, "op") === "end") {
      await asUser((q) => q("select public.end_merchant_contract_pause($1)", [str(f, "id")]));
      return "Contract pause ended; recurring deliveries resume from the next generated date.";
    }
    await asUser((q) => q("select public.pause_merchant_contract($1, $2, $3, $4)", [str(f, "org"), str(f, "from"), str(f, "until") || null, str(f, "reason")]));
    return "Contract paused: recurring deliveries for those dates will be skipped and recorded.";
  });
}
