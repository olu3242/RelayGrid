import { keepOfferingRescues } from "./services/rescue";
import { closePool, withService, type Q } from "./db";
import { env } from "./env";
import { withCorrelation } from "./context";
import { runGovernedAgent } from "./services/agents";
import { evaluateAndPropose } from "./services/agent-improvement";
import { runScheduledProviderReconciliation } from "./services/provider-reconciliation";
import { alreadyAsked, loadPolicies, rankRoute } from "./services/operations";
import { planCapacityAwareTerritory } from "./services/capacity-dispatch";
import { assessProspectPricing, followupDraft } from "@/domains/commercial/pipeline";
import { deliverPending } from "./services/notifications";
import { priceRecurring } from "./services/locate";
import { hostname } from "node:os";
import { log } from "./log";
import { appVersion } from "./services/health";
import { runRetention } from "./services/evidence";
import { checkPhotos } from "./services/photo-check";
import { storeFromEnv } from "./adapters/storage";
import { identityAdminFromEnv } from "./adapters/identity-admin";
import { processErasureTasks } from "./services/erasure";
import { sendOutbound } from "./services/outbound";
import { runTestProviderComparison, submitTestPayouts } from "./services/connections";
import { sendWebhooks } from "./services/merchant-webhooks";

/**
 * Transactional-outbox worker. Each event is claimed (SKIP LOCKED), handled in its own transaction and completed,
 * or failed with exponential backoff → dead-letter after max attempts (handled in SQL). Handlers are idempotent:
 * notifications use dedupe keys; agent runs are append-only records of proposals (never executions).
 */
export interface OutboxEvent { id: number; topic: string; organization_id: string | null; aggregate_id: string | null; payload: Record<string, unknown>; attempts: number; correlation_id?: string | null ; lease_epoch?: number | string }

const STATUS_COPY: Record<string, string> = {
  confirmed: "Your delivery is confirmed.", assigned: "A courier has been assigned.", picked_up: "Your package has been picked up.",
  delivered: "Your package was delivered.", failed: "We could not complete your delivery; operations is on it.", cancelled: "Your delivery was cancelled.",
};

export const handlers: Record<string, (q: Q, e: OutboxEvent) => Promise<string>> = {
  async "order.status_changed"(q, e) {
    const to = String(e.payload.to_status ?? e.payload.to ?? "");
    let atlas = "";
    if (to === "ready_for_pickup" && e.aggregate_id) {
      // B64 ATLAS (ORDER_CREATED): an order became plannable -> propose a planning run for the ready backlog
      const [b] = await q<{ ready: number; unplanned: number }>(
        "select count(*)::int ready, count(*) filter (where route_id is null)::int unplanned from public.delivery_orders where status = 'ready_for_pickup' and organization_id = $1", [e.organization_id]);
      const run = await runGovernedAgent(q, "ATLAS", { organizationId: e.organization_id, trigger: e.topic, input: { readyOrders: b!.unplanned, readyTotal: b!.ready, order: e.aggregate_id } }, { eventType: "ORDER_CREATED" });
      atlas = ` · ATLAS ${run.status}`;
    }
    // B107: the recipient hears about it too, if the merchant recorded that they agreed and the switch is on
    if (e.aggregate_id) await q("select public.queue_recipient_updates($1, $2, $3)", [e.aggregate_id, to, String(e.id)]);
    const body = STATUS_COPY[to];
    if (!body || !e.aggregate_id) return `no notification for status${atlas}`;
    const [o] = await q<{ requested_by: string; customer_user_id: string | null; organization_id: string }>(
      "select requested_by, customer_user_id, organization_id from public.delivery_orders where id = $1", [e.aggregate_id]);
    if (!o) return "order gone";
    const recipient = o.customer_user_id ?? o.requested_by;
    await q("select public.capture_notification($1)", [JSON.stringify({ organization_id: o.organization_id, recipient_user_id: recipient, category: "transactional",
      channel: "in_app", template: `order.${to}`, subject: `Order ${e.aggregate_id.slice(0, 8)}: ${to.replace("_", " ")}`, body, order_id: e.aggregate_id,
      source_topic: e.topic, dedupe_key: `outbox:${e.id}:in_app` })]);
    return `captured ${to}${atlas}`;
  },
  async "exception.opened"(q, e) {
    const run = await runGovernedAgent(q, "CLARA", { organizationId: e.organization_id, trigger: "exception.opened", input: { kind: e.payload.kind, orderRef: e.aggregate_id?.slice(0, 8) } }, { eventType: "CUSTOMER_ISSUE" });
    return `CLARA ${run.status}`;
  },
  async "prospect.created"(q, e) {
    const run = await runGovernedAgent(q, "NEXUS", { organizationId: e.organization_id, trigger: "prospect.created",
      input: { prospects: [{ id: e.aggregate_id, stage: "lead", daysSinceTouch: 5 }] } }, { eventType: "MERCHANT_INTEREST_RECEIVED" });
    return `NEXUS ${run.status}`;
  },
  // B67 merchant pipeline: the DB derives the stage and creates the work items; this subscriber adds what needs the TS engines
  async "prospect.pipeline_changed"(q, e) {
    const to = String(e.payload.to ?? "");
    if (!e.aggregate_id || !["INTEREST_RECEIVED", "QUALIFIED", "AT_RISK"].includes(to)) return `no automation for ${to}`;
    const [p] = await q<{ business_name: string; consent_to_contact: boolean; est_daily_orders: number | null; category: string | null; pipeline_stage: string }>(
      "select business_name, consent_to_contact, est_daily_orders, category, pipeline_stage from public.merchant_prospects where id = $1", [e.aggregate_id]);
    if (!p) return "prospect gone";
    if (to === "QUALIFIED") {
      const { pricing, compensation } = await loadPolicies(q);
      const a = assessProspectPricing({ estDailyOrders: p.est_daily_orders, category: p.category }, pricing, compensation);
      const [r] = await q<{ r: string }>("select public.record_pricing_assessment($1, $2) r", [e.aggregate_id, JSON.stringify(a)]);
      return `pricing assessment ${r!.r} (${a.recommendation})`;
    }
    const d = followupDraft({ businessName: p.business_name, consent: p.consent_to_contact, reason: to === "AT_RISK" ? "at_risk" : "interest" });
    const [r] = await q<{ r: string }>("select public.record_followup_draft($1, $2, $3, $4) r", [e.aggregate_id, to === "AT_RISK" ? "at_risk" : "interest", d.subject, d.body]);
    return `follow-up draft ${r!.r}`;
  },
  // B64 RELAY (DISPATCH_TIMEOUT): an offer was rejected or expired -> re-rank with the dispatch engine and recommend
  async "offer.rejected"(q, e) { return relay(q, e); },
  async "offer.expired"(q, e) { return relay(q, e); },
  // B64 PULSE (CAPACITY_SHORTAGE): nobody eligible for a route -> forecast demand from the last 28 days of orders
  async "capacity.shortage"(q, e) {
    const history = await q<{ date: string; zone: string; orders: number }>(
      `select (created_at at time zone 'America/Chicago')::date::text date, dropoff_postal_code zone, count(*)::int orders
         from public.delivery_orders where created_at > now() - interval '28 days' group by 1, 2 order by 1`);
    const run = await runGovernedAgent(q, "PULSE", { organizationId: e.organization_id, trigger: e.topic, input: { history, route: e.aggregate_id, shortage: e.payload } }, { eventType: "CAPACITY_SHORTAGE" });
    return `PULSE ${run.status}`;
  },
  // B64 GUARDIAN (POLICY_EXCEPTION): route economics refused or deferred dispatch -> policy review
  async "route.economics_rejected"(q, e) { return guardian(q, e); },
  async "route.economics_deferred"(q, e) { return guardian(q, e); },
  // B61: an order cancelled on a committed route left contribution below minimum; courier pay stays guaranteed
  async "route.contribution_shortfall"(q, e) { return guardian(q, e); },
  // B64 FINN (RECONCILIATION_DIFFERENCE)
  async "finance.reconciliation_difference"(q, e) {
    const p = e.payload as { trial_balance_cents?: number; unbalanced_entries?: number; settled_without_revenue?: number };
    const run = await runGovernedAgent(q, "FINN", { organizationId: e.organization_id, trigger: e.topic,
      input: { trialBalanceCents: Number(p.trial_balance_cents ?? 0), unbalancedEntries: Number(p.unbalanced_entries ?? 0), settledWithoutRevenue: Number(p.settled_without_revenue ?? 0), source: e.aggregate_id } },
      { eventType: "RECONCILIATION_DIFFERENCE" });
    return `FINN ${run.status}`;
  },
  // B64 SAGE (DAILY_OPERATIONS_CLOSED): the founder briefing is built from the recorded close metrics only
  async "operations.day_closed"(q, e) {
    const run = await runGovernedAgent(q, "SAGE", { organizationId: e.organization_id, trigger: e.topic, input: e.payload }, { eventType: "DAILY_OPERATIONS_CLOSED" });
    // B79: daily Observe -> Evaluate -> Recommend. Proposals wait for human review and activation.
    const imp = await evaluateAndPropose(q);
    return `SAGE ${run.status} · evaluator: ${imp.proposed.length} proposal(s)`;
  },
  async "feedback.negative"(q, e) {
    if (!e.aggregate_id) return "no order";
    // B57: idempotent by an explicit check (one active exception per order and kind); any other failure propagates, so the
    // event retries and dead-letters visibly instead of completing with no exception (it used to swallow every error).
    const open = await q<{ id: string }>("select id::text from public.exceptions where order_id = $1 and kind = 'late_delivery' and status in ('open','acknowledged')", [e.aggregate_id]);
    if (open[0]) return `exception already open ${open[0].id}`;
    const [{ id }] = await q<{ id: string }>("select public.open_exception('late_delivery', $1, $2, 'sev3')::text id", [e.aggregate_id, `negative customer feedback (rating ${e.payload.rating})`]) as [{ id: string }];
    return `exception opened ${id}`;
  },
};

async function relay(q: Q, e: OutboxEvent) {
  if (!e.aggregate_id) return "no route";
  const [r] = await q<{ status: string }>("select status from public.routes where id = $1", [e.aggregate_id]);
  if (!r || !["planned", "offered"].includes(r.status)) return `route ${r?.status ?? "gone"}: nothing to re-rank`;
  // B105: a courier who declined this route (or is still deciding) is not suggested again for it
  const asked = new Set(await alreadyAsked(q, e.aggregate_id));
  const ranked = (await rankRoute(q, e.aggregate_id)).map((x) => (asked.has(x.userId) ? { ...x, eligible: false } : x));
  const run = await runGovernedAgent(q, "RELAY", { organizationId: e.organization_id, trigger: e.topic,
    input: { route: e.aggregate_id, ranked: ranked.map((x) => ({ userId: x.userId, eligible: x.eligible, score: x.score })) } }, { eventType: "DISPATCH_TIMEOUT" });
  return `RELAY ${run.status}`;
}

async function guardian(q: Q, e: OutboxEvent) {
  const run = await runGovernedAgent(q, "GUARDIAN", { organizationId: e.organization_id, trigger: e.topic,
    input: { proposedAction: `policy.${e.topic.replace("route.", "")}`, route: e.aggregate_id, detail: e.payload } }, { eventType: "POLICY_EXCEPTION" });
  return `GUARDIAN ${run.status}`;
}

function handlerFor(topic: string) {
  if (handlers[topic]) return handlers[topic];
  if (topic.startsWith("order.")) return handlers["order.status_changed"];
  return null;
}

/**
 * Claim up to `limit` pending events (FOR UPDATE SKIP LOCKED: concurrent workers receive disjoint sets). B49: each claim is
 * leased to `workerId`; a claim first returns leases older than `outbox_lease_seconds` (a worker that died mid-event).
 */
export const claimEvents = (limit = 20, workerId: string | null = null) =>
  withService(null, (q) => q<OutboxEvent>("select * from app_private.outbox_claim($1, $2)", [limit, workerId]));

/** B49: set by SIGTERM/SIGINT. The event in hand finishes; claimed events not yet started are released, not abandoned. */
export const shutdown = { requested: false };

export interface BatchResult { done: number; failed: number; skipped: number; released: number; fenced: number }

export async function processBatch(limit = 20, workerId: string | null = null): Promise<BatchResult> {
  return handleClaimed(await claimEvents(limit, workerId), workerId);
}

const FENCED = Symbol("fenced");

/**
 * B78 (L21): each claimed event runs fence -> handler -> fenced completion in ONE transaction. outbox_fence locks the row and
 * checks the claim's lease epoch and owner, so the handler's effects and the completion commit together or not at all. A
 * worker whose lease was taken over before it started is fenced (no effect, logged); while a handler runs, its row lock keeps
 * the lease from being reclaimed, so a handler that outlives outbox_lease_seconds is not run twice. Failures are recorded by
 * a fenced outbox_fail in a separate transaction (a stale failure is ignored and logged).
 */
export async function handleClaimed(events: OutboxEvent[], workerId: string | null = null): Promise<BatchResult> {
  let done = 0, failed = 0, skipped = 0, released = 0, fenced = 0;
  const deferred = new Set<number>();
  for (const [i, e] of events.entries()) {
    if (deferred.has(e.id)) continue;
    if (shutdown.requested) {
      const rest = events.slice(i).filter((x) => !deferred.has(x.id)).map((x) => x.id);
      released = (await withService(null, (q) => q<{ n: number }>("select app_private.outbox_release($1::bigint[], $2) n", [rest, workerId])))[0]!.n;
      break;
    }
    const h = handlerFor(e.topic);
    const epoch = e.lease_epoch ?? 0;
    try {
      // B39: downstream work (agent runs, notifications) carries the originating request's correlation id
      const note = await withCorrelation(e.correlation_id, () => withService(null, async (q) => {
        const [f] = await q<{ ok: boolean }>("select app_private.outbox_fence($1, $2, $3) ok", [e.id, epoch, workerId]);
        if (!f!.ok) return FENCED;
        const r = h ? await h(q, e) : "no handler";
        await q("select app_private.outbox_complete($1, $2, $3)", [e.id, epoch, workerId]);
        return r;
      }));
      if (note === FENCED) { fenced++; log.warn("outbox event fenced: lease lost before start", { worker: workerId, id: e.id, topic: e.topic, epoch }); continue; }
      if (!h) skipped++;
      done++;
    } catch (err) {
      failed++;
      await withService(null, (q) => q("select app_private.outbox_fail($1, $2, $3, $4)", [e.id, epoch, workerId, String((err as Error).message).slice(0, 500)]));
      // B103: later events of the same record wait for this one's retry, so nobody reads "delivered" before "picked up"
      const later = events.slice(i + 1).filter((x) => x.aggregate_id !== null && x.aggregate_id === e.aggregate_id && x.topic === e.topic);
      if (later.length) {
        await withService(null, (q) => q("select app_private.outbox_defer($1::bigint[], $2)", [later.map((x) => x.id), workerId]));
        for (const x of later) deferred.add(x.id);
      }
    }
  }
  return { done, failed, skipped, released, fenced };
}

/** One worker tick: process the outbox, deliver captured notifications, report a heartbeat, evaluate alerts. */
export async function tick(workerId: string, opts: { evaluate?: boolean } = {}) {
  // B103: every step runs on its own; its success or failure is recorded, so a job that keeps failing reaches a person
  let results: { timer: string; error: string | null }[] = [];
  const step = async <T>(timer: string, label: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      const out = await fn();
      results.push({ timer, error: null });
      return out;
    } catch (e) {
      const error = String((e as Error).message || e).slice(0, 500);
      results.push({ timer, error });
      log.error(label, { worker: workerId, error });
      return null;
    }
  };
  const report = async () => {
    const sent = results; results = [];
    await withService(null, (q) => q("select public.record_worker_timers($1, $2)", [workerId, JSON.stringify(sent)]))
      .catch((e: unknown) => log.error("timer report failed", { worker: workerId, error: (e as Error).message }));
  };
  const r = await step("event_queue", "outbox batch failed", () => processBatch(20, workerId)) ?? { done: 0, failed: 0, skipped: 0, released: 0, fenced: 0 };
  // B64/B65 timer: offers past their expiry are expired every tick (was only an ops button), emitting offer.expired -> RELAY
  await step("expire_offers", "offer expiry failed", () => withService(null, (q) => q("select public.expire_offers()")));
  // B73: expired dispatch holds free their couriers; with capacity_dispatch_mode = 'auto' one replan request is drained per tick
  await step("expire_dispatch_holds", "hold expiry failed", () => withService(null, (q) => q("select public.expire_dispatch_holds()")));
  const replan = await step("capacity_replan", "capacity replan failed", () => drainReplan(workerId));
  if (replan) log.info("capacity replan", { worker: workerId, ...replan });
  // B127/B129/B134: questions nobody answered, positions nobody needs, and the limits that pause new orders
  const pilot = await step("pilot_sweep", "pilot sweep failed", () => withService(null, (q) => q<{ r: { expired: number; positions_deleted: number; intake: string | null } }>("select public.pilot_sweep() r")).then((x) => x[0]!.r));
  if (pilot?.intake) log.warn("new orders " + pilot.intake, { worker: workerId });
  // B132: parcels of a courier who stopped are offered until somebody collects them
  const rescues = await step("rescue_offers", "offering rescues failed", () => keepOfferingRescues());
  if (rescues && rescues.waiting > 0) log.info("rescues offered", { worker: workerId, ...rescues });
  // B67 timer: recurring schedules generate the next local day(s); idempotent per schedule and date, so every tick is safe
  await step("generate_due_recurring_orders", "recurring generation failed", () => withService(null, (q) => q("select public.generate_due_recurring_orders()")));
  // B87: price those drafts, so the merchant only has to confirm. Address lookups run between transactions.
  const recurring = await step("recurring_pricing", "recurring pricing failed", () => priceRecurring());
  if (recurring && recurring.priced + recurring.attention > 0) log.info("recurring pricing", { worker: workerId, ...recurring });
  // B77/L23 timer: WF20 operating-day close on the America/Chicago business-day schedule. Idempotent per day, catches up
  // missed days, serialized across workers by an advisory lock; a failing day retries with backoff, then dead-letters.
  type Close = { enabled: boolean; closed?: string[]; failed?: { day: string; error: string }[]; skipped?: string | string[] };
  const dayClose = await step("day_close", "scheduled day close failed", () => withService(null, (q) => q<{ r: Close }>("select public.run_scheduled_day_close() r")).then((x) => x[0]!.r));
  if (dayClose?.closed?.length || dayClose?.failed?.length) log.info("scheduled day close", { worker: workerId, closed: dayClose.closed, failed: dayClose.failed });
  // B80 timer: daily provider pull reconciliation (missing, duplicate, delayed, mismatched provider transactions)
  const providerRecon = await step("provider_reconciliation", "provider reconciliation failed", () => runScheduledProviderReconciliation(workerId));
  if (providerRecon && "run" in providerRecon) log.info("provider reconciliation", { worker: workerId, ...providerRecon });
  // B119: the same once a day against the test payment provider's own list, while a test-money switch is on
  const compared = await step("provider_comparison", "provider comparison failed", () => runTestProviderComparison());
  if (compared) log.info("provider comparison", { worker: workerId, ...compared });
  // B81 (L20): approved erasures finish in the identity provider and evidence store; holds are re-checked every run
  // The adapters are built inside the promise: a missing key throws there, and must cost this step only, not the rest of the tick.
  const erasure = await step("erasure", "erasure processing failed", async () => processErasureTasks((fn) => withService(null, fn), storeFromEnv(), identityAdminFromEnv()));
  if (erasure && erasure.claimed) log.info("erasure tasks", { worker: workerId, ...erasure });
  // B82 timer (WF22): document-expiry reminders (captured, never sent), eligibility review, restriction once expired
  await step("document_expiry_sweep", "document expiry sweep failed", () => withService(null, (q) => q("select public.document_expiry_sweep()")));
  // B83 timer (WF24): handover acknowledgement deadlines, absence expiry and designation expiry
  await step("continuity_sweep", "continuity sweep failed", () => withService(null, (q) => q("select public.continuity_sweep()")));
  // B67 timer: lifecycle stages that depend on time or on facts outside the prospect row (AT_RISK, INACTIVE, activation)
  await step("pipeline_sweep", "pipeline sweep failed", () => withService(null, (q) => q("select public.pipeline_sweep()")));
  // B104: workflow steps whose tracking failed are replayed in order; the deliveries themselves were never held up
  const tracking = await step("workflow_replay", "workflow replay failed", () => withService(null, (q) => q<{ r: { replayed: number; failed: number } }>("select public.replay_workflow_signals() r")).then((x) => x[0]!.r));
  if (tracking && tracking.replayed + tracking.failed > 0) log.warn("workflow tracking replay", { worker: workerId, ...tracking });
  await step("notification_delivery", "notification delivery failed", () => withService(null, (q) => deliverPending(q)));
  // B112: payouts a person approved go to the provider's test mode, for couriers who set up an account there
  const payouts = await step("test_payouts", "test payouts failed", () => submitTestPayouts());
  if (payouts && payouts.sent + payouts.failed > 0) log.info("test payouts", { worker: workerId, ...payouts });
  // B107/B108: messages that leave the app; nothing is queued while the switches are off
  const messages = await step("outbound_messages", "sending messages failed", () => sendOutbound());
  if (messages && messages.sent + messages.failed > 0) log.info("messages sent", { worker: workerId, ...messages });
  // B122: signed status updates to merchants' own systems
  const hooks = await step("merchant_webhooks", "sending merchant updates failed", () => sendWebhooks());
  if (hooks && hooks.sent + hooks.failed > 0) log.info("merchant updates sent", { worker: workerId, ...hooks });
  await withService(null, (q) => q("select public.worker_heartbeat($1, $2, $3, $4)", [workerId, r.done, r.failed, appVersion()]));
  await report();   // before the alerts below are evaluated
  type Alerts = { raised: number; resolved: number; active: string[] };
  const alerts: Alerts | null = opts.evaluate
    ? await step("alerts", "alert evaluation failed", () => withService(null, (q) => q<{ a: Alerts }>("select public.evaluate_alerts() a")).then((x) => x[0]!.a)) : null;
  // B108: critical alerts leave the app; B110: orders left waiting are planned again
  if (opts.evaluate) {
    // B117: orders that will miss their time are named while something can still be done; B124: last week's numbers, once
    await step("late_risk_sweep", "late risk sweep failed", () => withService(null, (q) => q("select public.late_risk_sweep()")));
    await step("weekly_report", "weekly report failed", () => withService(null, (q) => q("select public.run_weekly_report()")));
    await step("alert_messages", "queueing alert messages failed", () => withService(null, (q) => q("select public.queue_alert_messages()")));
    await step("photo_checks", "checking photos failed", () => checkPhotos());
    await step("ai_retention", "clearing old AI text failed", () => withService(null, (q) => q("select app_private.ai_sweep()")));
    await step("replan_waiting", "replanning waiting orders failed", () => withService(null, (q) => q("select public.replan_waiting_orders()")));
  }
  // B36: the retention sweep is attempted with each alert evaluation; the database grants at most one real sweep per day,
  // and none while `evidence_retention_sweep_enabled` is off (the default).
  const retention = opts.evaluate
    ? await step("evidence_retention", "retention sweep failed", async () => runRetention((fn) => withService(null, fn), storeFromEnv(), { workerId }))
    : null;
  // B50: bounded growth for operational tables (finished outbox events, closed rate windows, silent workers), batch-limited
  const pruned = opts.evaluate
    ? await step("pruning", "operational pruning failed", () => withService(null, (q) => q<{ p: { outbox_done: number; rate_limit_buckets: number; worker_heartbeats: number } }>("select app_private.prune_operational() p")).then((x) => x[0]!.p))
    : null;
  // B68: the intervention queue (staff can also refresh it from the founder page, so a stopped worker is still noticed)
  type Iv = { opened: number; auto_resolved: number; escalated: number; active: number };
  const interventions: Iv | null = opts.evaluate
    ? await step("interventions", "intervention refresh failed", () => withService(null, (q) => q<{ r: Iv }>("select public.refresh_interventions() r")).then((x) => x[0]!.r))
    : null;
  if (opts.evaluate) await report();
  if (interventions && interventions.opened + interventions.escalated > 0) log.warn("interventions", { worker: workerId, ...interventions });
  if (pruned && pruned.outbox_done + pruned.rate_limit_buckets + pruned.worker_heartbeats > 0) log.info("operational pruning", { worker: workerId, ...pruned });
  if (retention?.runId) log.info("retention sweep", { worker: workerId, candidates: retention.candidates, purged: retention.purged.length, failed: retention.failures.length });
  if (r.done + r.failed > 0 || (alerts && alerts.raised + alerts.resolved > 0)) log.info("worker tick", { worker: workerId, ...r, alerts });
  return { ...r, alerts, retention, pruned, interventions, dayClose, providerRecon, erasure };
}

/** B73: claim, plan and complete in separate transactions, so a failed plan rolls back fully and the request is retried visibly. */
export async function drainReplan(workerId: string) {
  const [{ m } = { m: null }] = await withService(null, (q) => q<{ m: string | null }>("select app_private.setting('capacity_dispatch_mode') #>> '{}' m"));
  if (m !== "auto") return null;
  // B110: outside its limits nothing is claimed, so the request waits and runs once the limits allow it
  const [{ b } = { b: null }] = await withService(null, (q) => q<{ b: string | null }>("select public.auto_dispatch_check() b"));
  if (b) return null;
  const [{ r } = { r: null }] = await withService(null, (q) => q<{ r: { id: string; territory_id: string; reasons: string[] } | null }>("select public.claim_replan_request($1) r", [workerId]));
  if (!r) return null;
  try {
    const res = await withService(null, (q) => planCapacityAwareTerritory(q, r.territory_id, new Date(), { automatic: true }));
    await withService(null, (q) => q("select public.complete_replan_request($1, true, $2)", [r.id, JSON.stringify({ reasons: r.reasons, ...res })]));
    return { request: r.id, reasons: r.reasons, created: res.created, offered: res.offered, refused: res.refused.length };
  } catch (e) {
    await withService(null, (q) => q("select public.complete_replan_request($1, false, $2)", [r.id, JSON.stringify({ reasons: r.reasons, error: (e as Error).message })]));
    throw e;
  }
}

/**
 * B49 graceful shutdown. On SIGTERM/SIGINT the loop stops claiming, the event in hand completes, unstarted claims are released,
 * a final heartbeat is sent and the pool closes. If draining exceeds `graceMs` the process exits non-zero; anything still
 * held is reclaimed by the next claim once its lease expires (at-least-once, idempotent handlers).
 */
export async function runWorker(id: string, opts: { graceMs?: number; idleMs?: number; maxTicks?: number; stuckMs?: number; onStuck?: () => void } = {}) {
  env();   // misconfiguration must stop the process; inside the loop it would only be logged, every tick, forever
  const graceMs = opts.graceMs ?? 25_000, idleMs = opts.idleMs ?? 2000, stuckMs = opts.stuckMs ?? 15 * 60_000;
  let n = 0, wake: (() => void) | null = null;
  const stop = (signal: string) => {
    if (shutdown.requested) return;
    shutdown.requested = true;
    log.info("worker stopping", { worker: id, signal, grace_ms: graceMs });
    wake?.();
    setTimeout(() => { log.error("worker drain exceeded grace period", { worker: id }); process.exit(1); }, graceMs).unref();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
  log.info("worker started", { worker: id, version: appVersion() });
  while (!shutdown.requested && (opts.maxTicks === undefined || n < opts.maxTicks)) {
    // B103: limits end a stuck query; this ends a worker stuck on anything else. The host restarts it and leases are reclaimed.
    const watchdog = setTimeout(() => { log.error("worker stuck: stopping so the host restarts it", { worker: id, after_ms: stuckMs }); (opts.onStuck ?? (() => process.exit(1)))(); }, stuckMs);
    const r = await tick(id, { evaluate: n++ % 15 === 0 }).catch((e: unknown) => { log.error("worker tick failed", { worker: id, error: (e as Error).message }); return null; }).finally(() => clearTimeout(watchdog));
    if (shutdown.requested) break;
    if (!r || r.done + r.failed === 0) await new Promise<void>((res) => { wake = res; setTimeout(res, idleMs); }).finally(() => { wake = null; });
  }
  await withService(null, (q) => q("select public.worker_heartbeat($1, 0, 0, $2)", [id, appVersion()])).catch(() => undefined);
  log.info("worker stopped", { worker: id });
  await closePool();
}

// CLI: `npm run worker` polls until SIGTERM/SIGINT, then drains.
if (process.argv[1]?.endsWith("worker.ts")) {
  const id = `worker.${hostname().toLowerCase().replace(/[^a-z0-9.-]/g, "-").slice(0, 40)}.${process.pid}`;
  void runWorker(id).then(() => process.exit(0), (e: unknown) => { log.error("worker crashed", { worker: id, error: (e as Error).message }); process.exit(1); });
}
