import type { Q } from "../db";

/**
 * B31 notifications. Messages are rendered from versioned templates and captured by capture_notification (consent,
 * opt-out, quiet hours, dedupe, cost estimate). Delivery: in-app is the only channel that delivers in the pilot; email,
 * SMS and push are recorded as blocked_external_disabled (D-017/D-018). No provider credentials exist in this codebase.
 */
export class TemplateError extends Error {}

export function renderTemplate(body: string, vars: Record<string, string | number>): string {
  const out = body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k: string) => {
    if (!(k in vars)) throw new TemplateError(`missing template variable ${k}`);
    return String(vars[k]).replace(/[<>]/g, "").slice(0, 300);
  });
  return out;
}

export interface CaptureInput { templateCode: string; channel: "email" | "sms" | "push" | "in_app"; recipientUserId: string | null; organizationId?: string | null;
  orderId?: string | null; vars: Record<string, string | number>; dedupeKey: string; sourceTopic?: string }

export async function captureFromTemplate(svc: Q, i: CaptureInput): Promise<string> {
  const [t] = await svc<{ version: number; category: string; subject: string | null; body: string; urgent: boolean }>(
    "select version, category, subject, body, urgent from public.notification_templates where code = $1 and channel = $2 and active order by version desc limit 1",
    [i.templateCode, i.channel]);
  if (!t) throw new TemplateError(`no active template ${i.templateCode}/${i.channel}`);
  const [r] = await svc<{ id: string }>("select public.capture_notification($1)::text id", [JSON.stringify({
    organization_id: i.organizationId ?? null, recipient_user_id: i.recipientUserId, category: t.category, channel: i.channel, template: i.templateCode,
    template_version: t.version, subject: t.subject ? renderTemplate(t.subject, i.vars) : null, body: renderTemplate(t.body, i.vars), urgent: t.urgent,
    order_id: i.orderId ?? null, source_topic: i.sourceTopic ?? null, dedupe_key: i.dedupeKey })]);
  return r!.id;
}

/** Delivery pass (idempotent). Deferred messages wait for deliver_after; external channels never leave the system. */
export async function deliverPending(svc: Q, limit = 100): Promise<{ delivered: number; blocked: number; deferred: number }> {
  const rows = await svc<{ id: string; channel: string; due: boolean }>(
    `select n.id::text, n.channel, (n.deliver_after is null or n.deliver_after <= now()) due from public.notifications n
      where n.status = 'captured' and not exists (select 1 from public.notification_deliveries d where d.notification_id = n.id
            and d.outcome in ('delivered_in_app','blocked_external_disabled'))
      order by n.created_at limit $1`, [limit]);
  let delivered = 0, blocked = 0, deferred = 0;
  for (const r of rows) {
    if (!r.due) { deferred++; continue; }
    if (r.channel === "in_app") { await svc("select public.record_notification_attempt($1, 'delivered_in_app')", [r.id]); delivered++; }
    else { await svc("select public.record_notification_attempt($1, 'blocked_external_disabled')", [r.id]); blocked++; }
  }
  return { delivered, blocked, deferred };
}
