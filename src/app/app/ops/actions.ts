"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { describeDispatch, describePlan, executeSuggestion } from "@/server/services/agent-execution";
import { processBatch } from "@/server/worker";
import { confirmAtSeenPrice, locateAddress, locateAndQuote, moveAndConfirm } from "@/server/services/locate";
import { geocoderFromEnv } from "@/server/adapters/routing";
import { chicagoLocalToIso } from "@/lib/time";
import { offerRescue } from "@/server/services/rescue";
import { planCapacityAwareTerritory } from "@/server/services/capacity-dispatch";
import { supportReply } from "@/server/services/drafts";
import { recommendRecovery, type ExceptionKind } from "@/domains/recovery/recommend";

const P = "/app/ops";
const OPS = ["owner", "admin", "dispatcher"];

export async function planRoutes(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const startIn = Math.min(Math.max(Number(str(f, "start_in") || 60), 15), 24 * 60);
    const r = await withService(actor, (q) => planTerritory(q, str(f, "territory"), new Date(Date.now() + startIn * 60000)));
    return describePlan(r);
  });
}

/** B73: capacity-aware planning; routes only for couriers free within the hour, each held for and offered to its courier. */
export async function planCapacity(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const r = await withService(actor, (q) => planCapacityAwareTerritory(q, str(f, "territory")));
    const carried = Object.entries(r.carried).map(([k, n]) => `${n} ${k.replaceAll("_", " ")}`).join(", ");
    return `Capacity plan: ${r.created} route(s) for ${r.freeCouriers} free courier(s), ${r.offered} offered and held.${r.asked ? ` ${r.asked} courier(s) asked to take one more order.` : ""}${r.refused.length ? ` ${r.refused.length} refused (${r.refused.map((x) => x.reason).join("; ")}).` : ""}${carried ? ` Carried: ${carried}.` : ""}${r.escalations.length ? ` ${r.escalations.length} order(s) escalated.` : ""}`;
  });
}

export async function dispatch(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const r = await withService(actor, (q) => dispatchRoute(q, str(f, "route"), 2));
    return describeDispatch(r);
  });
}

/** B132: the courier cannot go on. Their parcels are offered to others at once; where nobody says yes, the worker keeps asking. */
export async function rescue(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS), address = str(f, "address"), zip = str(f, "zip");
    let place: Record<string, unknown> | null = null;
    if (address) {
      const geocoder = geocoderFromEnv(), at = str(f, "lat") && str(f, "lng") ? { lat: Number(str(f, "lat")), lng: Number(str(f, "lng")) } : geocoder && await locateAddress(address, zip, geocoder);
      if (!at) throw new Error("The meeting place could not be found in its ZIP code. Nothing was changed.");
      place = { address, postal_code: zip, ...at };
    }
    const r = await asUser(async (q) => (await q<{ r: { new_route: string | null; held: number; sent_back: number; paid_cents: number } }>("select public.rescue_route($1, $2, $3) r", [str(f, "route"), str(f, "reason"), place && JSON.stringify(place)]))[0]!.r);
    const n = r.new_route ? await withService(actor, (q) => offerRescue(q, r.new_route!)).catch(() => 0) : 0;
    return `Route stopped. ${r.held} parcel(s) go to another courier${r.held ? ` (${n} asked)` : ""}, ${r.sent_back} order(s) wait to be planned again. The first courier is paid $${(r.paid_cents / 100).toFixed(2)}.`;
  });
}

/** B110: anyone who runs operations can stop it at once; only an owner or admin can start it (Settings). */
export async function stopAutomatic(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.set_switch('automatic_dispatch', false, $1)", [str(f, "reason")])); return "Automatic dispatch stopped. Nothing is offered without a person now."; });
}

/** B105: a person accepts a suggestion and it runs at once through the normal service, or turns it down. */
export async function decideSuggestion(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    if (str(f, "decision") === "no") {
      await asUser((q) => q("select public.review_agent_run($1, 'rejected')", [str(f, "run")]));
      return "Suggestion turned down.";
    }
    return withService(actor, (q) => executeSuggestion(q, str(f, "run")));
  });
}

export async function housekeeping(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const what = str(f, "what");
    if (what === "worker") {
      const r = await processBatch(100);
      return `Event queue: ${r.done} processed, ${r.failed} failed (retried with backoff).`;
    }
    const n = await withService(actor, async (q) => {
      if (what === "expire") return (await q<{ n: number }>("select public.expire_offers() n"))[0]!.n;
      if (what === "late") return (await q<{ n: number }>("select public.detect_late_deliveries() n"))[0]!.n;
      if (what === "recurring") return (await q<{ n: number }>("select public.generate_recurring_orders((now() at time zone 'America/Chicago')::date) n"))[0]!.n;
      throw new Error("unknown task");
    });
    return `${what}: ${n} affected.`;
  });
}

const RECOVERY = ["return", "retry_same_route", "redeliver", "reschedule", "replacement_courier", "address_correction", "alternate_destination"] as const;
const RESPONSIBILITY = ["merchant_wrong_address", "merchant_requested", "recipient_unavailable", "courier_error", "platform_failure", "unclear"] as const;

/** B27 failed-order recovery. Detaching actions need the package handed back first; the DB enforces custody, pay-once and history. */
export async function recoverFailed(f: FormData) {
  return act(P, async () => {
    const action = str(f, "action") as (typeof RECOVERY)[number];
    if (!RECOVERY.includes(action)) throw new Error("Choose a recovery action.");
    const detail: Record<string, unknown> = {};
    if (action === "reschedule") {
      detail.window_start = chicagoLocalToIso(str(f, "window_start"));          // the form shows San Antonio time, whatever zone the server runs in
      detail.window_end = chicagoLocalToIso(str(f, "window_end"));
    }
    if (action === "address_correction" || action === "alternate_destination") {
      for (const k of ["dropoff_address", "dropoff_postal_code"]) detail[k] = str(f, k);
      const geocoder = geocoderFromEnv(), typed = str(f, "dropoff_lat") && str(f, "dropoff_lng") ? { lat: Number(str(f, "dropoff_lat")), lng: Number(str(f, "dropoff_lng")) } : null;
      const at = typed ?? (geocoder && await locateAddress(String(detail.dropoff_address), String(detail.dropoff_postal_code), geocoder));
      if (!at) throw new Error(geocoder ? "The new address could not be found in its ZIP code. Nothing was changed." : "Enter the new address's latitude and longitude.");   // blank used to become 0, 0
      detail.dropoff_lat = at.lat; detail.dropoff_lng = at.lng;
      if (action === "alternate_destination" && str(f, "recipient_name")) detail.recipient_name = str(f, "recipient_name");
    }
    await asUser((q) => q("select public.recover_failed_order($1, $2, $3, $4, $5)",
      [str(f, "order"), action, str(f, "reason"), JSON.stringify(detail), `ui-recover-${str(f, "order")}-${str(f, "nonce")}`]));
    return action === "return" ? "Return started; the courier brings the package back to the merchant."
      : action === "retry_same_route" ? "Order back in transit on its original route."
      : "Order detached from its original route (history and attempt pay kept) and is ready for re-planning.";
  });
}

/** B29 responsibility assessment (D-020). Pricing is snapshotted; merchant charges are posted by finance only. */
export async function assessReturn(f: FormData) {
  return act(P, async () => {
    const resp = str(f, "responsibility") as (typeof RESPONSIBILITY)[number];
    if (!RESPONSIBILITY.includes(resp)) throw new Error("Choose who was responsible.");
    const [r] = await asUser(async (q) => {
      const [a] = await q<{ id: string }>("select public.assess_return($1, $2, $3, $4, $5)::text id",
        [str(f, "order"), str(f, "kind"), resp, str(f, "note") || null, `ui-assess-${str(f, "order")}-${str(f, "kind")}-${str(f, "nonce")}`]);
      return q<{ decision: string; amount_cents: number; basis: string }>("select decision, amount_cents, basis from public.return_assessments where id = $1", [a!.id]);
    });
    return `Assessed: ${r!.decision.replaceAll("_", " ")}${r!.amount_cents ? ` $${(r!.amount_cents / 100).toFixed(2)}` : ""} — ${r!.basis}.`;
  });
}

export async function exceptionAction(f: FormData) {
  return act(P, async () => {
    const id = str(f, "id"), op = str(f, "op");
    if (op === "recommend") {
      const actor = await requirePlatformRole(OPS);
      await withService(actor, async (q) => {
        const [x] = await q<{ kind: ExceptionKind; retry_count: number }>("select kind, retry_count from public.exceptions where id = $1", [id]);
        if (!x) throw new Error("Exception not found.");
        await q("select public.set_exception_recommendations($1, $2)", [id, JSON.stringify(recommendRecovery(x.kind, { retryCount: x.retry_count, maxRetries: 2 }))]);
      });
      return "Recommendations attached (proposals only — operators decide).";
    }
    await asUser(async (q) => {
      if (op === "ack") await q("select public.acknowledge_exception($1)", [id]);
      else if (op === "resolve") await q("select public.resolve_exception($1, $2, $3, '{}'::jsonb)", [id, str(f, "root_cause"), str(f, "resolution")]);
      else if (op === "attempt") await q("select public.record_recovery_attempt($1, $2, $3, $4)", [id, str(f, "action"), str(f, "succeeded") === "yes", str(f, "note") || null]);
      else throw new Error("unknown operation");
    });
    return `Exception ${op} recorded.`;
  });
}

/** B58: route controls that already existed in the database (B08/B09) with no operator surface. */
export async function routeControl(f: FormData) {
  return act(P, async () => {
    const op = str(f, "op"), reason = str(f, "reason");
    if (reason.length < 3) throw new Error("Give a reason (at least 3 characters).");
    if (op === "cancel") { await asUser((q) => q("select public.cancel_route_plan($1, $2)", [str(f, "route"), reason])); return "Route cancelled; its orders are released for the next plan."; }
    if (op === "reassign") { await asUser((q) => q("select public.reassign_route($1, $2)", [str(f, "route"), reason])); return "Route released from its courier and re-offered on the next dispatch; the courier's capacity reservation is cleared."; }
    throw new Error("unknown route action");
  });
}

/** B58/WF20: operating-day close. Once per day; the result records whether the day reconciled. */
export async function closeDay(f: FormData) {
  return act(P, async () => {
    const day = str(f, "day");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Choose a day.");
    const r = await asUser(async (q) => (await q<{ r: { reconciled?: boolean } }>("select public.close_operating_day($1::date) r", [day]))[0]!.r);
    return r.reconciled ? `Day ${day} closed and reconciled.` : `Day ${day} closed but NOT reconciled — see the close metrics and work the open items.`;
  });
}

// B82: answer a support request (reply captured in-app for the requester; audited)
export async function respondSupport(f: FormData) {
  return act("/app/ops", async () => {
    const draft = str(f, "draft"), text = str(f, "response");
    await asUser(async (q) => {
      const from = draft ? (await q<{ a: { kind: string; subject: string; body: string } }>("select public.begin_agent_action($1) a", [draft]))[0]!.a : null;
      if (from && (from.kind !== "reply_support" || from.subject !== str(f, "id"))) throw new Error("That draft belongs to another request.");
      await q("select public.respond_support_request($1, $2, $3)", [str(f, "id"), text, f.get("close") === "on"]);
      if (from) await q("select public.finish_agent_action($1, 'done', 'Reply sent.', $2)", [draft, from.body.replace(/\s+/g, " ").trim() !== text.replace(/\s+/g, " ").trim()]);
    });
    return "Reply recorded; the requester sees it in the app.";
  });
}

/** B83 (WF24): the designated backup works the handover checklist, acknowledges, and (with intake_control) pauses intake. */
export async function handoverControl(f: FormData) {
  return act("/app/ops", async () => {
    const op = str(f, "op");
    if (op === "item") { await asUser((q) => q("select public.complete_handover_item($1, $2, $3)", [str(f, "id"), str(f, "item"), str(f, "note") || null])); return "Checklist item done."; }
    if (op === "ack") {
      const r = (await asUser((q) => q<{ r: { interventions_assigned: number } }>("select public.acknowledge_handover($1) r", [str(f, "id")])))[0]!.r;
      return `Handover acknowledged; ${r.interventions_assigned} open item(s) assigned to you until the founder returns.`;
    }
    if (op === "intake") {
      const pause = str(f, "pause") === "1";
      await asUser((q) => q("select public.set_intake_paused($1, $2)", [pause, str(f, "reason")]));
      return pause ? "New on-demand intake paused." : "Intake reopened.";
    }
    throw new Error("Unknown handover action.");
  });
}

/** B92: customers' own requests belong to the platform, and operations confirms them (no online payment in the pilot). */
export async function customerRequest(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS), order = str(f, "order"), op = str(f, "op");
    if (op === "quote") { const qt = await locateAndQuote(actor, order); return `Quoted $${(qt.price_cents / 100).toFixed(2)}.`; }
    if (op === "confirm") return confirmAtSeenPrice(asUser, actor, order);
    if (op === "ready") { await asUser((q) => q("select public.transition_order($1, 'ready_for_pickup', null)", [order])); return "Ready for pickup: it can be planned now."; }
    if (op !== "decline") throw new Error("Unknown action.");
    if (str(f, "reason").length < 3) throw new Error("Say why, so the customer knows.");
    await asUser((q) => q("select public.transition_order($1, 'cancelled', $2)", [order, str(f, "reason")]));
    return "Request declined. The customer is told in the app.";
  });
}
/** B116: move a customer's request to a time that is still free. */
export async function moveRequest(f: FormData) {
  return act(P, async () => {
    const [s, e] = str(f, "free_time").split("/");
    if (!s || !e) throw new Error("Choose a free time.");
    return moveAndConfirm(asUser, await requirePlatformRole(OPS), str(f, "order"), chicagoLocalToIso(s), chicagoLocalToIso(e), false);
  });
}

/** A first version of a reply. It waits in the reply field; nobody gets it until a person sends it. */
export async function draftReply(f: FormData) {
  return act("/app/ops", async () => {
    const user = await requirePlatformRole(OPS), id = str(f, "id");
    const [r] = await asUser((q) => q<{ category: string; message: string; order: string | null }>(
      `select s.category, s.message, case when o.id is not null then coalesce(o.merchant_reference, left(o.id::text, 8)) || ', ' || replace(o.status, '_', ' ') end "order"
         from public.support_requests s left join public.delivery_orders o on o.id = s.order_id where s.id = $1 and s.status <> 'closed'`, [id]));
    if (!r) throw new Error("That request is closed.");
    const body = await supportReply(r, { user });
    await withService(user, (q) => q("select public.propose_agent_action('CLARA', 'reply_support', $1, $2, $3, $4, $5)", [id, `Reply about ${r.category.replaceAll("_", " ")}`, "A support request waits for an answer.", body, user]));
    return "Draft written. Check it in the reply field, then send it.";
  });
}
