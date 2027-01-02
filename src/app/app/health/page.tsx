import { asUser } from "@/server/auth";
import { readiness } from "@/server/services/health";
import { Badge, Button, Card, Flash, PageHeader, Stat, Stats, Table, when } from "../../_ui/ui";
import { acknowledge, requeue, setRetentionSweep } from "./actions";

export const dynamic = "force-dynamic";
type H = { outbox: Record<string, number>; workers: { worker_id: string; age_seconds: number; processed: number; failed: number; version: string | null }[];
  orders: Record<string, number>; routes: Record<string, number>; exceptions: Record<string, number>; payments: Record<string, number>; payouts: Record<string, number>;
  notifications: Record<string, number>; evidence: Record<string, number>; inference: { budget_cents: number; spent_cents: number; pct: number } };

type Runtime = { lease_seconds: number; depth: Record<string, number>; oldest_pending_seconds: number | null;
  topics: { topic: string; pending: number; processing: number; retrying: number; dead: number; oldest_seconds: number | null }[];
  in_flight: { id: number; topic: string; owner: string | null; epoch: number; attempts: number; lease_age_seconds: number; expired: boolean }[];
  retrying: { id: number; topic: string; attempts: number; max_attempts: number; next_attempt_at: string; last_error: string | null; next_action: string }[];
  recovery: { at: string; kind: string; outbox_id: number; topic: string | null; worker: string | null; epoch: number; detail: string | null }[] };

type Incidents = { jobs: number; timers: { timer: string; since: string; failures: number; last_error: string | null }[]; outages: { started_at: string; ended_at: string }[];
  tracking: { signals: number; records: number; last_error: string | null } };
const span = (a: string, b: string) => { const m = Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`; };

type Retention = { enabled: boolean; policy_recorded: boolean; candidates: number; legal_holds: number; as_of: string };

export default async function Health({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    h: (await q<{ h: H }>("select public.ops_health() h"))[0]!.h,
    ready: await readiness(q),
    alerts: await q<{ id: string; rule: string; severity: string; status: string; summary: string; opened_at: Date; ack_note: string | null }>(
      "select id::text, rule, severity, status, summary, opened_at, ack_note from public.ops_alerts order by (status = 'resolved'), opened_at desc limit 30"),
    retention: (await q<{ r: Retention | null }>("select public.evidence_retention_status() r"))[0]!.r,
    runs: await q<{ id: string; as_of: string; dry_run: boolean; worker_id: string; started_at: string; finished_at: string | null; candidates: number | null; purged: number | null; failed: number | null }>(
      "select id::text, as_of::text, dry_run, worker_id, started_at, finished_at, candidates, purged, failed from public.evidence_retention_runs order by started_at desc limit 8"),
    dead: await q<{ id: string; topic: string; attempts: number; last_error: string | null }>("select id::text, topic, attempts, last_error from public.list_dead_letters(20)"),
    inc: (await q<{ r: Incidents }>("select public.runtime_incidents() r"))[0]!.r,
    rt: (await q<{ r: Runtime }>("select public.runtime_status() r"))[0]!.r,
  }));
  const { h } = d, tone = (n: number) => (n > 0 ? "warn" : "good") as "warn" | "good";
  return (
    <>
      <PageHeader title="System health" subtitle="Founder operations console: live counts from the database. Alerts are raised and cleared by the worker; people acknowledge them.">
        <Badge tone={d.ready.ready ? "good" : "bad"}>{d.ready.ready ? "ready" : "not ready"}</Badge>
      </PageHeader>
      <Flash sp={sp} />
      <Stats label="Key figures" cols="md:grid-cols-2 xl:grid-cols-4">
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
      </Stats>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card title="Readiness checks" label="recorded">
          <Table head={["Check", "Result", "Detail"]} rows={d.ready.checks.map((c) => [c.name, <Badge key="r" tone={c.ok ? "good" : "bad"}>{c.ok ? "pass" : "fail"}</Badge>, <span key="d" className="text-xs text-quiet">{c.detail}</span>])} />
        </Card>
        <Card title="Alerts" label="recorded">
          <Table head={["Rule", "Severity", "Status", "Summary", ""]} empty="No alerts recorded." rows={d.alerts.map((a) => [a.rule,
            <Badge key="s" tone={a.severity === "critical" ? "bad" : a.severity === "warning" ? "warn" : "info"}>{a.severity}</Badge>, a.status,
            <span key="m" className="text-xs">{a.summary}{a.ack_note && <em className="block not-italic text-quiet">ack: {a.ack_note}</em>}</span>,
            a.status === "open" ? <form key="f" action={acknowledge} className="flex gap-1"><input type="hidden" name="id" value={a.id} /><input name="note" aria-label={`Acknowledgement note for ${a.rule}`} placeholder="note" required className="w-24" /><Button variant="ghost" type="submit">Ack</Button></form> : null])} />
        </Card>
        <Card title="Background jobs" label="recorded" className="xl:col-span-2">
          <Table label="Failing jobs" head={["Job", "Failing since", "Failures", "Error"]} empty={d.inc.jobs ? `All ${d.inc.jobs} jobs are working.` : "No job has reported yet."}
            rows={d.inc.timers.map((t) => [t.timer.replaceAll("_", " "), when(new Date(t.since)), t.failures, <span key="e" className="text-xs text-rose-200">{t.last_error}</span>])} />
          <Table label="Outages" head={["Processing stopped", "Came back", "For"]} empty="No outages recorded." rows={d.inc.outages.map((o) => [when(new Date(o.started_at)), when(new Date(o.ended_at)), span(o.started_at, o.ended_at)])} />
          {d.inc.tracking.signals > 0 && <p role="note" className="mt-2 text-sm text-amber-200">Workflow tracking is behind for {d.inc.tracking.records} record(s); deliveries are not affected. {d.inc.tracking.last_error}</p>}
        </Card>
        <Card title="Runtime (B78)" fold label="recorded" className="xl:col-span-2">
          <div className="mb-3 flex flex-wrap gap-4 text-sm">
            <span>Pending <strong>{d.rt.depth.pending ?? 0}</strong></span><span>In flight <strong>{d.rt.depth.processing ?? 0}</strong></span>
            <span>Retrying <strong>{d.rt.retrying.length}</strong></span><span>Dead <strong>{d.rt.depth.dead ?? 0}</strong></span>
            <span>Oldest pending <strong>{d.rt.oldest_pending_seconds == null ? "—" : `${d.rt.oldest_pending_seconds}s`}</strong></span><span>Lease <strong>{d.rt.lease_seconds}s</strong></span>
          </div>
          <Table label="Queue by topic" head={["Topic", "Pending", "In flight", "Retrying", "Dead", "Oldest"]} empty="Queue is empty." rows={d.rt.topics.map((t) => [t.topic, t.pending, t.processing, t.retrying, t.dead, t.oldest_seconds == null ? "—" : `${t.oldest_seconds}s`])} />
          {d.rt.in_flight.length > 0 && <Table label="In-flight leases" head={["Event", "Topic", "Owner", "Epoch", "Lease age", ""]} empty="" rows={d.rt.in_flight.map((f) => [f.id, f.topic, f.owner ?? "—", f.epoch, `${f.lease_age_seconds}s`, f.expired ? <Badge key="x" tone="warn">expired (held by a live transaction until reclaimed)</Badge> : null])} />}
          {d.rt.retrying.length > 0 && <Table label="Retrying events" head={["Event", "Topic", "Attempts", "Next attempt", "Last error", "Next action"]} empty="" rows={d.rt.retrying.map((r) => [r.id, r.topic, `${r.attempts}/${r.max_attempts}`, when(r.next_attempt_at), <span key="e" className="text-xs">{r.last_error}</span>, <span key="n" className="text-xs">{r.next_action}</span>])} />}
          <Table label="Recovery history" head={["When", "Kind", "Event", "Topic", "Worker", "Epoch", "Detail"]} empty="No recoveries recorded." rows={d.rt.recovery.map((r) => [when(r.at), <Badge key="k" tone={r.kind === "dead_lettered" ? "bad" : r.kind === "fenced" || r.kind === "lease_expired" ? "warn" : "info"}>{r.kind}</Badge>, r.outbox_id, r.topic ?? "—", r.worker ?? "—", r.epoch, <span key="d" className="text-xs">{r.detail}</span>])} />
          <p className="mt-2 text-xs text-quiet">Each claim carries a lease epoch. A handler and its completion commit in one transaction; a worker that lost its lease is fenced and commits nothing (L21).</p>
        </Card>
        <Card title="Dead-lettered events" fold={!d.dead.length} note={d.dead.length} label="recorded" className="xl:col-span-2">
          <Table head={["Event", "Topic", "Attempts", "Last error", ""]} empty="No dead letters." rows={d.dead.map((e) => [e.id, e.topic, e.attempts, <span key="e" className="text-xs text-rose-200">{e.last_error}</span>,
            <form key="f" action={requeue} className="flex gap-1"><input type="hidden" name="id" value={e.id} /><input name="reason" aria-label={`Requeue reason for event ${e.id}`} placeholder="reason" required className="w-28" /><Button variant="ghost" type="submit">Requeue</Button></form>])} />
          <p className="mt-2 text-xs text-quiet">Requeue is owner/admin only and audited. Events are never edited or dropped.</p>
        </Card>
        {d.retention && (
          <Card title="Evidence retention sweep" fold label="recorded" className="xl:col-span-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge tone={d.retention.enabled ? "warn" : "info"}>{d.retention.enabled ? "purge enabled" : "dry runs only"}</Badge>
              <Badge tone={d.retention.policy_recorded ? "good" : "warn"}>{d.retention.policy_recorded ? "R24 policy recorded" : "R24 policy not recorded"}</Badge>
              <span className="text-soft">{d.retention.candidates} object(s) past retention today · {d.retention.legal_holds} on legal hold (never purged)</span>
            </div>
            <Table head={["Started", "Day", "Mode", "Worker", "Candidates", "Purged", "Failed"]} empty="No sweep has run. The worker records one each evaluation tick."
              rows={d.runs.map((r) => [when(r.started_at), r.as_of, r.dry_run ? "dry run" : "purge", r.worker_id, r.candidates ?? "running", r.purged ?? "—",
                r.failed ? <Badge key="f" tone="bad">{r.failed}</Badge> : (r.failed ?? "—")])} />
            <form action={setRetentionSweep} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="enabled" value={d.retention.enabled ? "false" : "true"} />
              <label className="min-w-64! flex-1">Reason (20+ characters, audited)<input name="reason" required minLength={20} /></label>
              <Button variant={d.retention.enabled ? "ghost" : "danger"} disabled={!d.retention.enabled && !d.retention.policy_recorded}>
                {d.retention.enabled ? "Disable purge" : "Enable purge"}</Button>
            </form>
            {!d.retention.enabled && !d.retention.policy_recorded && <p className="mt-2 text-xs text-quiet">Enabling waits for the published record-retention policy (readiness R24). Until then every sweep is a dry run that deletes nothing.</p>}
          </Card>)}
        <Card title="Workers" fold={!!h.workers.length} note={h.workers.length ? `${h.workers.length} seen` : "none"} label="recorded" className="xl:col-span-2">
          <Table head={["Worker", "Last heartbeat", "Processed", "Failed", "Version"]} empty="No worker has reported. Start one with npm run worker." rows={h.workers.map((w) => [w.worker_id, `${w.age_seconds}s ago`, w.processed, w.failed, w.version ?? "—"])} />
        </Card>
      </div>
    </>
  );
}
