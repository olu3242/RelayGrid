import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, Stat, Stats, Table, when } from "../../_ui/ui";
import { requeueWorkflow } from "./actions";

export const dynamic = "force-dynamic";

type Summary = { code: string; name: string; sla_minutes: number; running: number; waiting: number; stuck: number; failed: number; completed: number; cancelled: number };
type Instance = { id: string; definition_code: string; workflow: string; aggregate_kind: string; aggregate_id: string; display_status: string; current_step: string | null;
  next_action: string | null; owner_role: string | null; retry_attempts: number; dead_letters: number; outstanding_events: number; duration_seconds: number;
  outcome: string | null; last_progress_at: string };
type Step = { definition_code: string; seq: number; name: string; kind: string; automation: string; source: string | null; match_value: string | null; owner_role: string | null };

const TONE: Record<string, string> = { completed: "good", running: "info", waiting: "warn", stuck: "bad", failed: "bad", cancelled: "muted" };
const AUTO_TONE: Record<string, string> = { AUTOMATED_LOCAL: "good", AUTOMATED_SIMULATED_PROVIDER: "info", PARTIALLY_AUTOMATED: "warn", ASSISTED: "warn", MANUAL: "muted",
  BLOCKED_EXTERNAL: "bad", NOT_IMPLEMENTED: "bad", AUTOMATED_VERIFIED_STAGING: "good" };
const dur = (s: number) => (s < 3600 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim().slice(0, 8) : "");

/**
 * B65 Workflow OS monitor. Every row comes from public.workflow_monitor / workflow_* under RLS (platform staff see all;
 * org owners/admins/dispatchers their organization). Instances are created only by database triggers on real business
 * tables and the outbox — this page never writes workflow state. Intervention is the audited dead-letter requeue.
 */
export default async function Workflows({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const code = /^WF\d{2}$/.test(one(sp.wf)) ? one(sp.wf) : "";
  const { summary, attention, recent, steps } = await asUser(async (q) => ({
    summary: await q<Summary>(
      `select d.code, d.name, d.sla_minutes,
              count(*) filter (where m.display_status = 'running')::int running, count(*) filter (where m.display_status = 'waiting')::int waiting,
              count(*) filter (where m.display_status = 'stuck')::int stuck, count(*) filter (where m.display_status = 'failed')::int failed,
              count(*) filter (where m.display_status = 'completed')::int completed, count(*) filter (where m.display_status = 'cancelled')::int cancelled
         from public.workflow_definitions d left join public.workflow_monitor m on m.definition_code = d.code and m.definition_version = d.version
        where d.status = 'active' group by d.code, d.name, d.sla_minutes order by d.code`),
    attention: await q<Instance>(
      `select id::text, definition_code, workflow, aggregate_kind, aggregate_id, display_status, current_step, next_action, owner_role, retry_attempts,
              dead_letters, outstanding_events, duration_seconds, outcome, last_progress_at
         from public.workflow_monitor where display_status in ('failed','stuck','waiting') and ($1::text is null or definition_code = $1)
        order by case display_status when 'failed' then 0 when 'stuck' then 1 else 2 end, last_progress_at limit 100`, [code || null]),
    recent: await q<Instance>(
      `select id::text, definition_code, workflow, aggregate_kind, aggregate_id, display_status, current_step, next_action, owner_role, retry_attempts,
              dead_letters, outstanding_events, duration_seconds, outcome, last_progress_at
         from public.workflow_monitor where display_status in ('running','completed','cancelled') and ($1::text is null or definition_code = $1)
        order by last_progress_at desc limit 50`, [code || null]),
    steps: code ? await q<Step>(
      `select s.definition_code, s.seq, s.name, s.kind, s.automation, s.source, s.match_value, s.owner_role
         from public.workflow_steps s join public.workflow_definitions d on d.code = s.definition_code and d.version = s.definition_version and d.status = 'active'
        where s.definition_code = $1 order by s.seq`, [code]) : [],
  }));
  const tot = (k: keyof Summary) => summary.reduce((a, r) => a + Number(r[k]), 0);
  const row = (i: Instance, act: boolean) => [
    <a key="w" className="text-accent underline" href={`/app/workflows?wf=${i.definition_code}`}>{i.definition_code}</a>,
    <span key="a" className="text-xs">{i.aggregate_kind} · <code>{i.aggregate_id.slice(0, 13)}</code></span>,
    <Badge key="s" tone={TONE[i.display_status] ?? "muted"}>{i.display_status}</Badge>,
    i.current_step ?? "—", i.next_action ?? (i.outcome ? `outcome: ${i.outcome}` : "—"), i.owner_role ?? "—",
    `${i.retry_attempts}${i.dead_letters ? ` · ${i.dead_letters} dead` : ""}`, dur(Number(i.duration_seconds)), when(i.last_progress_at),
    act && i.dead_letters > 0
      ? <form key="f" action={requeueWorkflow} className="flex gap-1"><input type="hidden" name="id" value={i.id} />
          <input name="reason" aria-label={`Requeue reason for ${i.definition_code} ${i.id}`} placeholder="reason" required className="w-24" />
          <Button variant="ghost" type="submit">Requeue</Button></form>
      : null];
  return (
    <>
      <PageHeader title="Workflows" subtitle="WF01–WF25 as they actually execute: every instance is opened by a real transaction or event, never by this page." />
      <Flash sp={sp} />
      <Stats label="Key figures" cols="md:grid-cols-5">
        <Stat label="Running" value={tot("running")} />
        <Stat label="Waiting" value={tot("waiting")} tone={tot("waiting") ? "warn" : "default"} hint="approval, decision or external action" />
        <Stat label="Stuck (past SLA)" value={tot("stuck")} tone={tot("stuck") ? "bad" : "good"} />
        <Stat label="Failed (dead letter)" value={tot("failed")} tone={tot("failed") ? "bad" : "good"} />
        <Stat label="Completed" value={tot("completed")} tone="good" hint={`${tot("cancelled")} cancelled`} />
      </Stats>
      <div className="mt-4 grid gap-4">
        <Card title={`Needs attention${code ? ` · ${code}` : ""} (${attention.length})`} label="recorded"
          actions={code ? <a className="text-sm text-accent underline" href="/app/workflows">All workflows</a> : undefined}>
          <Table label="Workflows needing attention" head={["Workflow", "Aggregate", "Status", "Step", "Next action", "Owner", "Retries", "Age", "Last progress", ""]}
            empty="No failed, stuck or waiting workflows." rows={attention.map((i) => row(i, true))} />
          <p className="mt-2 text-xs text-quiet">Requeue is owner/admin only (aal2) and audited; it replays the dead-lettered events, never edits them.</p>
        </Card>
        <Card title="Definitions" fold={!!code} label="recorded">
          <Table label="Workflow definitions" head={["Code", "Workflow", "SLA", "Running", "Waiting", "Stuck", "Failed", "Completed"]}
            rows={summary.map((s) => [<a key="c" className="text-accent underline" href={`/app/workflows?wf=${s.code}`}>{s.code}</a>, s.name, dur(s.sla_minutes * 60),
              s.running, s.waiting, s.stuck, s.failed, s.completed])} />
        </Card>
        {code && (
          <Card title={`${code} steps and automation boundaries`} label="recorded">
            <Table label={`${code} steps`} head={["#", "Step", "Kind", "Automation", "Observed from", "Owner"]} empty="This workflow has no observable steps."
              rows={steps.map((s) => [s.seq, s.name, s.kind, <Badge key="a" tone={AUTO_TONE[s.automation] ?? "muted"}>{s.automation}</Badge>,
                s.source ? <code key="o" className="text-xs">{s.source}:{s.match_value}</code> : "not observable", s.owner_role ?? "—"])} />
          </Card>
        )}
        <Card title={`Recent${code ? ` · ${code}` : ""}`} label="recorded">
          <Table label="Recent workflows" head={["Workflow", "Aggregate", "Status", "Step", "Next / outcome", "Owner", "Retries", "Duration", "Last progress", ""]}
            empty="No workflow instances yet." rows={recent.map((i) => row(i, false))} />
        </Card>
      </div>
    </>
  );
}
