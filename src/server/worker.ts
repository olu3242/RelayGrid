import { withService, type Q } from "./db";
import { runGovernedAgent } from "./services/agents";
import { deliverPending } from "./services/notifications";

/**
 * Transactional-outbox worker. Each event is claimed (SKIP LOCKED), handled in its own transaction and completed,
 * or failed with exponential backoff → dead-letter after max attempts (handled in SQL). Handlers are idempotent:
 * notifications use dedupe keys; agent runs are append-only records of proposals (never executions).
 */
export interface OutboxEvent { id: number; topic: string; organization_id: string | null; aggregate_id: string | null; payload: Record<string, unknown>; attempts: number }

const STATUS_COPY: Record<string, string> = {
  confirmed: "Your delivery is confirmed.", assigned: "A courier has been assigned.", picked_up: "Your package has been picked up.",
  delivered: "Your package was delivered.", failed: "We could not complete your delivery; operations is on it.", cancelled: "Your delivery was cancelled.",
};

export const handlers: Record<string, (q: Q, e: OutboxEvent) => Promise<string>> = {
  async "order.status_changed"(q, e) {
    const to = String(e.payload.to_status ?? e.payload.to ?? "");
    const body = STATUS_COPY[to];
    if (!body || !e.aggregate_id) return "no notification for status";
    const [o] = await q<{ requested_by: string; customer_user_id: string | null; organization_id: string }>(
      "select requested_by, customer_user_id, organization_id from public.delivery_orders where id = $1", [e.aggregate_id]);
    if (!o) return "order gone";
    const recipient = o.customer_user_id ?? o.requested_by;
    await q("select public.capture_notification($1)", [JSON.stringify({ organization_id: o.organization_id, recipient_user_id: recipient, category: "transactional",
      channel: "in_app", template: `order.${to}`, subject: `Order ${e.aggregate_id.slice(0, 8)}: ${to.replace("_", " ")}`, body, order_id: e.aggregate_id,
      source_topic: e.topic, dedupe_key: `outbox:${e.id}:in_app` })]);
    return `captured ${to}`;
  },
  async "exception.opened"(q, e) {
    const run = await runGovernedAgent(q, "CLARA", { organizationId: e.organization_id, trigger: "exception.opened", input: { kind: e.payload.kind, orderRef: e.aggregate_id?.slice(0, 8) } });
    return `CLARA ${run.status}`;
  },
  async "prospect.created"(q, e) {
    const run = await runGovernedAgent(q, "NEXUS", { organizationId: e.organization_id, trigger: "prospect.created",
      input: { prospects: [{ id: e.aggregate_id, stage: "lead", daysSinceTouch: 5 }] } });
    return `NEXUS ${run.status}`;
  },
  async "feedback.negative"(q, e) {
    if (!e.aggregate_id) return "no order";
    await q("select public.open_exception('late_delivery', $1, $2, 'sev3')", [e.aggregate_id, `negative customer feedback (rating ${e.payload.rating})`]).catch(() => {});
    return "exception requested";
  },
};

function handlerFor(topic: string) {
  if (handlers[topic]) return handlers[topic];
  if (topic.startsWith("order.")) return handlers["order.status_changed"];
  return null;
}

export async function processBatch(limit = 20): Promise<{ done: number; failed: number; skipped: number }> {
  const events = await withService(null, (q) => q<OutboxEvent>("select * from app_private.outbox_claim($1)", [limit]));
  let done = 0, failed = 0, skipped = 0;
  for (const e of events) {
    const h = handlerFor(e.topic);
    try {
      const note = h ? await withService(null, (q) => h(q, e)) : "no handler";
      if (!h) skipped++;
      await withService(null, (q) => q("select app_private.outbox_complete($1)", [e.id]));
      done++;
      void note;
    } catch (err) {
      failed++;
      await withService(null, (q) => q("select app_private.outbox_fail($1, $2)", [e.id, String((err as Error).message).slice(0, 500)]));
    }
  }
  return { done, failed, skipped };
}

// CLI: `npm run worker` polls until interrupted.
if (process.argv[1]?.endsWith("worker.ts")) {
  const loop = async () => {
    for (;;) {
      const r = await processBatch().catch((e) => { console.error("worker error", e); return { done: 0, failed: 0, skipped: 0 }; });
      await withService(null, (q) => deliverPending(q)).catch((e) => console.error("delivery error", e));
      if (r.done + r.failed === 0) await new Promise((res) => setTimeout(res, 2000));
      else console.log(JSON.stringify({ at: new Date().toISOString(), ...r }));
    }
  };
  void loop();
}
