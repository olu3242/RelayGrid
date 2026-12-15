import { asUser } from "@/server/auth";
import { readiness } from "@/server/services/health";
import { Badge, Button, Card, Flash, PageHeader, Stat, Table } from "../../_ui/ui";
import { acknowledge, requeue } from "./actions";

export const dynamic = "force-dynamic";
type H = { outbox: Record<string, number>; workers: { worker_id: string; age_seconds: number; processed: number; failed: number; version: string | null }[];
  orders: Record<string, number>; routes: Record<string, number>; exceptions: Record<string, number>; payments: Record<string, number>; payouts: Record<string, number>;
  notifications: Record<string, number>; evidence: Record<string, number>; inference: { budget_cents: number; spent_cents: number; pct: number } };

export default async function Health({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    h: (await q<{ h: H }>("select public.ops_health() h"))[0]!.h,
    ready: await readiness(q),
    alerts: await q<{ id: string; rule: string; severity: string; status: string; summary: string; opened_at: Date; ack_note: string | null }>(
      "select id::text, rule, severity, status, summary, opened_at, ack_note from public.ops_alerts order by (status = 'resolved'), opened_at desc limit 30"),
    dead: await q<{ id: string; topic: string; attempts: number; last_error: string | null }>("select id::text, topic, attempts, last_error from public.list_dead_letters(20)"),
  }));
  const { h } = d, tone = (n: number) => (n > 0 ? "warn" : "good") as "warn" | "good";
  return (
    <>
      <PageHeader title="System health" subtitle="Founder operations console: live counts from the database. Alerts are raised and cleared by the worker; people acknowledge them.">
        <Badge tone={d.ready.ready ? "good" : "bad"}>{d.ready.ready ? "ready" : "not ready"}</Badge>
      </PageHeader>
      <Flash sp={sp} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Outbox pending" value={h.outbox.pending ?? 0} hint={`oldest ${h.outbox.oldest_pending_seconds ?? 0}s · retrying ${h.outbox.retrying ?? 0}`} tone={(h.outbox.oldest_pending_seconds ?? 0) > 300 ? "warn" : "good"} />
        <Stat label="Dead letters" value={h.outbox.dead ?? 0} tone={tone(h.outbox.dead ?? 0)} />
        <Stat label="Workers reporting" value={h.workers.filter((w) => w.age_seconds <= 120).length} hint={`${h.workers.length} known`} tone={h.workers.some((w) => w.age_seconds <= 120) ? "good" : "bad"} />
        <Stat label="Open sev1/sev2 · overdue" value={`${h.exceptions.open_sev1_sev2 ?? 0} · ${h.exceptions.overdue ?? 0}`} tone={tone((h.exceptions.open_sev1_sev2 ?? 0) + (h.exceptions.overdue ?? 0))} />
        <Stat label="Ready orders waiting for a route" value={h.orders.ready_unplanned_stale ?? 0} hint="beyond threshold" tone={tone(h.orders.ready_unplanned_stale ?? 0)} />
        <Stat label="Routes deferred / rejected (7d)" value={`${h.routes.economic_deferred ?? 0} / ${h.routes.economic_rejected ?? 0}`} hint="economic gate" />
        <Stat label="Payments failed · payouts failed" value={`${h.payments.failed ?? 0} · ${h.payouts.failed ?? 0}`} hint="simulated providers" tone={tone((h.payments.failed ?? 0) + (h.payouts.failed ?? 0))} />
        <Stat label="Evidence missing (24h)" value={h.evidence.missing_24h ?? 0} tone={(h.evidence.missing_24h ?? 0) > 0 ? "bad" : "good"} />
        <Stat label="Notifications failed (24h)" value={h.notifications.failed_24h ?? 0} hint={`${h.notifications.deferred_24h ?? 0} deferred for quiet hours`} />
        <Stat label="AI inference spend" value={`${h.inference.pct}%`} hint={`of ${(h.inference.budget_cents / 100).toFixed(2)} USD budget`} tone={h.inference.pct >= 80 ? "warn" : "good"} />
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card title="Readiness checks" label="recorded">
          <Table head={["Check", "Result", "Detail"]} rows={d.ready.checks.map((c) => [c.name, <Badge key="r" tone={c.ok ? "good" : "bad"}>{c.ok ? "pass" : "fail"}</Badge>, <span key="d" className="text-xs text-cloud/60">{c.detail}</span>])} />
        </Card>
        <Card title="Alerts" label="recorded">
          <Table head={["Rule", "Severity", "Status", "Summary", ""]} empty="No alerts recorded." rows={d.alerts.map((a) => [a.rule,
            <Badge key="s" tone={a.severity === "critical" ? "bad" : a.severity === "warning" ? "warn" : "info"}>{a.severity}</Badge>, a.status,
            <span key="m" className="text-xs">{a.summary}{a.ack_note && <em className="block not-italic text-cloud/50">ack: {a.ack_note}</em>}</span>,
            a.status === "open" ? <form key="f" action={acknowledge} className="flex gap-1"><input type="hidden" name="id" value={a.id} /><input name="note" aria-label={`Acknowledgement note for ${a.rule}`} placeholder="note" required className="w-24" /><Button variant="ghost" type="submit">Ack</Button></form> : null])} />
        </Card>
        <Card title="Dead-lettered events" label="recorded" className="xl:col-span-2">
          <Table head={["Event", "Topic", "Attempts", "Last error", ""]} empty="No dead letters." rows={d.dead.map((e) => [e.id, e.topic, e.attempts, <span key="e" className="text-xs text-rose-200">{e.last_error}</span>,
            <form key="f" action={requeue} className="flex gap-1"><input type="hidden" name="id" value={e.id} /><input name="reason" aria-label={`Requeue reason for event ${e.id}`} placeholder="reason" required className="w-28" /><Button variant="ghost" type="submit">Requeue</Button></form>])} />
          <p className="mt-2 text-xs text-cloud/45">Requeue is owner/admin only and audited. Events are never edited or dropped.</p>
        </Card>
        <Card title="Workers" label="recorded" className="xl:col-span-2">
          <Table head={["Worker", "Last heartbeat", "Processed", "Failed", "Version"]} empty="No worker has reported. Start one with npm run worker." rows={h.workers.map((w) => [w.worker_id, `${w.age_seconds}s ago`, w.processed, w.failed, w.version ?? "—"])} />
        </Card>
      </div>
    </>
  );
}
