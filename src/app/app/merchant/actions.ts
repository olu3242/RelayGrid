"use server";
import { createHash } from "node:crypto";
import { redirect } from "next/navigation";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { confirmAtSeenPrice, locateAndQuote, moveAndConfirm } from "@/server/services/locate";
import { inviteLink, trackingUrl } from "@/server/invite";
import { validateOrderCsv } from "@/domains/orders/csv";
import { log } from "@/server/log";
import { dbErrorMessage } from "@/server/db";
import { withFlash } from "@/lib/flash";
import { startInvoicePayment } from "@/server/services/connections";
import { chicagoLocalToIso, toChicagoLocal } from "@/lib/time";

const P = "/app/merchant";
/** B116: a chosen free time wins over typed times. */
const freeTime = (f: FormData) => { const [s, e] = str(f, "free_time").split("/"); return s && e ? { start: chicagoLocalToIso(s), end: chicagoLocalToIso(e) } : null; };

function orderPayload(f: FormData) {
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
async function quoteVisible(orderId: string) {
  const sub = await asUser(async (q, s) => {
    const r = await q("select 1 from public.delivery_orders where id = $1", [orderId]);
    if (!r.length) throw new Error("Order not found.");
    return s.sub;
  });
  return locateAndQuote(sub, orderId);
}

/** B90: keep the addresses the merchant asked to keep. The order exists by now, so a full address book must not fail it. */
async function remember(org: string, f: FormData) {
  for (const side of ["pickup", "dropoff"] as const) {
    if (f.get(`remember_${side}`) !== "on") continue;
    const address = str(f, `${side}_address`), who = side === "dropoff" ? str(f, "recipient_name") : "";
    await asUser((q) => q("select public.save_organization_location($1, $2)", [org, JSON.stringify({
      label: [who, address].filter(Boolean).join(", ").slice(0, 60), address, postal_code: str(f, `${side}_postal_code`),
      lat: num(f, `${side}_lat`), lng: num(f, `${side}_lng`), instructions: str(f, `${side}_instructions`),
      contact_name: who, contact_phone: side === "dropoff" ? str(f, "recipient_phone") : "" })]))
      .catch((e: unknown) => log.warn("address not remembered", { side, error: (e as Error).message }));
  }
}

export async function forgetLocation(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.delete_organization_location($1)", [str(f, "id")])); return "Address removed."; });
}

const saveUpdates = (order: string, f: FormData) => asUser((q) => q("select public.set_recipient_contact($1, $2, $3, $4)", [order, str(f, "updates_email"), f.get("updates_sms") === "on", f.get("updates_agreed") === "on"]));

export async function recipientUpdates(f: FormData) {
  return act(P, async () => { await saveUpdates(str(f, "order"), f); return str(f, "updates_email") || f.get("updates_sms") === "on" ? "The recipient will get updates for this order." : "The recipient gets no updates for this order."; });
}

/** B111: on to the provider's page. The invoice changes only when the provider's signed event arrives. */
export async function payInvoice(f: FormData) {
  let url: string;
  try { url = await startInvoicePayment(str(f, "invoice")); } catch (e) { redirect(withFlash(P, "error", dbErrorMessage(e))); }
  redirect(url);
}

export async function createOrder(f: FormData) {
  return act(P, async () => {
    const org = str(f, "org"), key = str(f, "idem");
    const id = await asUser(async (q) => (await q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [org, JSON.stringify(orderPayload(f)), key]))[0]!.id);
    await remember(org, f);
    // the order exists by now: a problem with the updates is said, it does not undo the order
    const noUpdates = str(f, "updates_email") || f.get("updates_sms") === "on" ? await saveUpdates(id, f).then(() => "", (e: unknown) => ` Updates for the recipient were not saved: ${dbErrorMessage(e)}.`) : "";
    try {
      const qt = await quoteVisible(id);
      return (qt.economically_viable ? `Order ${id.slice(0, 8)} quoted at $${(qt.price_cents / 100).toFixed(2)}. Confirm it to book.`
        : `Order ${id.slice(0, 8)} quoted but held: ${qt.reasons.join("; ")}`) + noUpdates;
    } catch (e) {
      return `Order ${id.slice(0, 8)} saved as draft — not priced: ${(e as Error).message}${noUpdates}`;
    }
  });
}

export async function requote(f: FormData) {
  return act(P, async () => { const qt = await quoteVisible(str(f, "order")); return `Quoted $${(qt.price_cents / 100).toFixed(2)}`; });
}

export async function transition(f: FormData) {
  return act(P, async () => {
    if (str(f, "to") === "confirmed") return confirmAtSeenPrice(asUser, await asUser(async (_q, s) => s.sub), str(f, "order"));
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), str(f, "to"), str(f, "reason") || null]));
    return `Order moved to ${str(f, "to").replaceAll("_", " ")}.`;
  });
}

/** B116/B128: another time; where the time changes the price, the new price is shown before anything is booked. */
export async function moveTime(f: FormData) {
  return act(P, async () => {
    const t = freeTime(f);
    if (!t) throw new Error("Choose a free time.");
    return moveAndConfirm(asUser, await asUser(async (_q, s) => s.sub), str(f, "order"), t.start, t.end);
  });
}

/** B131: ready now, or in so many minutes. */
export async function pickupReady(f: FormData) {
  return act(P, async () => {
    const min = num(f, "minutes") ?? 0;
    await asUser((q) => q("select public.set_pickup_ready($1, $2, $3)", [str(f, "order"), min, str(f, "note") || null]));
    return min ? `Thank you. The courier sees that it is ready in ${min} minutes.` : "Thank you. The courier sees that it is ready.";
  });
}

/** B120: every order of this schedule gets these updates. */
export async function recurringUpdates(f: FormData) {
  return act(P, async () => {
    const wanted = Boolean(str(f, "updates_email")) || f.get("updates_sms") === "on";
    await asUser((q) => q("select public.set_recurring_contact($1, $2, $3, $4)", [str(f, "id"), str(f, "updates_email"), f.get("updates_sms") === "on", f.get("updates_agreed") === "on"]));
    return wanted ? "The recipient will get updates for every new order of this schedule." : "New orders of this schedule send no updates.";
  });
}

export async function trackingLink(f: FormData) {
  return act(P, async () => {
    const token = await asUser(async (q) => (await q<{ t: string }>("select public.create_tracking_link($1, 72) t", [str(f, "order")]))[0]!.t);
    return `Tracking link (shown once, valid 72h): ${trackingUrl(token)}`;
  });
}

export async function stopTracking(f: FormData) {
  return act(P, async () => {
    const n = await asUser(async (q) => (await q<{ n: number }>("select public.revoke_tracking_links($1) n", [str(f, "order")]))[0]!.n);
    return n ? `${n} tracking link(s) turned off.` : "This order has no active tracking link.";
  });
}

/** B91: the PIN is shown once and only its hash is kept; a new one replaces the old one and clears a lockout. */
export async function newPin(f: FormData) {
  return act(P, async () => {
    const pin = await asUser(async (q) => (await q<{ p: string }>("select public.issue_delivery_pin($1) p", [str(f, "order")]))[0]!.p);
    return `Delivery PIN for order ${str(f, "order").slice(0, 8)}: ${pin}. Give it to the recipient only; it is shown once.`;
  });
}

/** B89: correct a booked order before it is routed. Anything that affects the price sends it back to be priced and confirmed again. */
export async function correctOrder(f: FormData) {
  return act(P, async () => {
    const id = str(f, "order");
    const { patch, sub } = await asUser(async (q, s) => {
      const [o] = await q<Record<string, string | number | Date | null>>(`select pickup_address, pickup_postal_code, dropoff_address, dropoff_postal_code, recipient_name, recipient_phone,
        pickup_instructions, dropoff_instructions, package_count, weight_grams, window_start, window_end from public.delivery_orders where id = $1`, [id]);
      if (!o) throw new Error("Order not found.");
      const p: Record<string, string | number | null> = {};
      for (const k of ["pickup_address", "pickup_postal_code", "dropoff_address", "dropoff_postal_code", "recipient_name", "recipient_phone", "pickup_instructions", "dropoff_instructions"])
        if (str(f, k) !== (o[k] ?? "")) p[k] = str(f, k) || null;
      for (const k of ["package_count", "weight_grams"]) if (num(f, k) !== o[k]) p[k] = num(f, k);
      for (const k of ["window_start", "window_end"]) if (str(f, k) !== toChicagoLocal(o[k] as Date | null)) p[k] = str(f, k) ? chicagoLocalToIso(str(f, k)) : null;
      // a new address must never keep the old address's coordinates
      for (const side of ["pickup", "dropoff"]) if (`${side}_address` in p || `${side}_postal_code` in p || num(f, `${side}_lat`) !== null) {
        p[`${side}_lat`] = num(f, `${side}_lat`); p[`${side}_lng`] = num(f, `${side}_lng`);
      }
      if (!Object.keys(p).length) throw new Error("Nothing was changed.");
      await q("select public.amend_order($1, $2, $3, 'corrected by the merchant')", [id, num(f, "version"), JSON.stringify(p)]);
      return { patch: p, sub: s.sub };
    });
    const [now] = await asUser((q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [id]));
    if (now?.status !== "draft") return `Order ${id.slice(0, 8)} corrected (${Object.keys(patch).length} field(s)). The price is unchanged.`;
    try {
      const qt = await locateAndQuote(sub, id);
      return qt.economically_viable ? `Order ${id.slice(0, 8)} corrected and priced again at $${(qt.price_cents / 100).toFixed(2)}. Confirm it to book.` : `Order ${id.slice(0, 8)} corrected but held: ${qt.reasons.join("; ")}`;
    } catch (e) { return `Order ${id.slice(0, 8)} corrected and saved as draft — not priced: ${(e as Error).message}`; }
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
    return `Recurring schedule ${id.slice(0, 8)} saved. Orders are created automatically on each scheduled day and priced; confirm each one to book it.`;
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
    if (str(f, "op") === "status") {
      const status = str(f, "status");
      if (!["active", "suspended"].includes(status)) throw new Error("Choose suspend or restore.");
      await asUser((q) => q("select public.set_member_status($1, $2, $3, $4)", [org, user, status, str(f, "reason")]));
      return status === "active" ? "Access restored." : "Access suspended.";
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

/** B87: a holiday or closing day. No schedule chosen means every schedule of the merchant. */
export async function skipDate(f: FormData) {
  return act(P, async () => {
    if (str(f, "op") === "clear") { await asUser((q) => q("select public.clear_recurring_override($1)", [str(f, "id")])); return "That date runs as scheduled again."; }
    await asUser((q) => q("select public.set_recurring_override($1, $2, $3::date, $4)", [str(f, "org"), str(f, "schedule") || null, str(f, "date"), str(f, "reason")]));
    return `No recurring deliveries will be created for ${str(f, "date")}. An order already created for that date must be cancelled separately.`;
  });
}

// B93: the same support desk customers use; replies arrive in Updates
export async function askSupport(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.open_support_request($1, $2, $3)", [str(f, "order") || null, str(f, "category"), str(f, "message")]));
    return "Request sent. The reply appears here.";
  });
}
export async function closeSupport(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.close_support_request($1)", [str(f, "id")])); return "Request closed."; });
}
