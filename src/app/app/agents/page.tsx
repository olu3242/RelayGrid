import { asUser } from "@/server/auth";
import { FORBIDDEN_ACTIONS } from "@/domains/agents/runtime";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { activateImprovement, evaluateNow, recordOutcome, review, reviewImprovement, runNow, toggle } from "./actions";

export default async function Agents({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    defs: await q<{ code: string; name: string; responsibility: string; capabilities: string[]; triggers: string[]; confidence_threshold: string; max_cost_cents: number; max_retries: number; enabled: boolean; kill_reason: string | null }>(
      "select code, name, responsibility, capabilities, triggers, confidence_threshold, max_cost_cents, max_retries, enabled, kill_reason from public.agent_definitions order by code"),
    runs: await q<{ id: string; agent_code: string; trigger: string; status: string; mode: string; action: string | null; confidence: string | null; evidence: string[]; denial_reason: string | null; created_at: Date; review: string | null; outcome: string | null }>(
      "select r.id::text, agent_code, trigger, status, mode, action, confidence, evidence, denial_reason, created_at, (select decision from public.agent_run_reviews v where v.run_id = r.id) review, (select result_status from public.agent_run_outcomes o where o.run_id = r.id) outcome from public.agent_runs r order by created_at desc limit 40"),
    perf: await q<{ agent_code: string; instruction_version: string; mode: string; runs: number; recommendations: number; reviewed: number; accepted: number; rejected: number; outcomes: number; succeeded: number; outcome_failed: number; avg_improvement: string | null; avg_rating: string | null }>(
      "select agent_code, instruction_version, mode, runs, recommendations, reviewed, accepted, rejected, outcomes, succeeded, outcome_failed, avg_improvement, avg_rating from public.agent_performance order by agent_code, instruction_version, mode"),
    props: await q<{ id: string; agent_code: string; kind: string; from_version: string | null; proposed_version: string | null; rationale: string; status: string; proposed_by: string; review_note: string | null; created_at: Date }>(
      "select id::text, agent_code, kind, from_version, proposed_version, rationale, status, proposed_by, review_note, created_at from public.agent_improvement_proposals order by created_at desc limit 20"),
  }));
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Agents" subtitle="Agents propose; deterministic services decide and execute through guarded RPCs. No live model is connected: runs use deterministic brains (mode simulated or deterministic_fallback, with the recorded reason). Inference stays disabled until a provider, prices and a monthly budget are approved." >
        <Badge tone="warn">simulated mode</Badge>
      </PageHeader>
      <Flash sp={sp} />
      <div className="grid gap-4">
        <Card title="Roster & kill switches" label="recorded">
          <Table head={["Agent", "Responsibility", "Capabilities", "Triggers", "Conf. ≥", "Cost cap", "State", ""]} rows={d.defs.map((a) => [
            <span key="c" className="font-display font-semibold">{a.code}</span>, <span key="r" className="text-cloud/70">{a.name} — {a.responsibility}</span>,
            <span key="cap" className="text-xs text-cloud/60">{a.capabilities.join(", ")}</span>, <span key="t" className="text-xs text-cloud/60">{a.triggers.join(", ")}</span>,
            Number(a.confidence_threshold).toFixed(2), `${a.max_cost_cents}¢`,
            a.enabled ? <Badge key="s" tone="good">enabled</Badge> : <span key="s"><Badge tone="bad">killed</Badge><div className="text-[11px] text-cloud/50">{a.kill_reason}</div></span>,
            <div key="a" className="flex gap-1">
              <form action={toggle} className="flex gap-1">{hidden("code", a.code)}{hidden("enabled", a.enabled ? "no" : "yes")}{a.enabled && <input name="reason" placeholder="kill reason" required className="w-32!" />}<Button variant={a.enabled ? "danger" : "primary"}>{a.enabled ? "Kill" : "Enable"}</Button></form>
              {["SAGE", "FINN", "PULSE"].includes(a.code) && <form action={runNow}>{hidden("code", a.code)}<Button variant="ghost">Run</Button></form>}
            </div>,
          ])} />
          <p className="mt-3 text-xs text-cloud/50">Forbidden for every agent (enforced in runtime and by a database constraint): {FORBIDDEN_ACTIONS.join(", ")}.</p>
        </Card>
        <Card title="Run history (append-only)" label="recorded">
          <Table head={["When", "Agent", "Trigger", "Status", "Mode", "Proposal", "Conf.", "Evidence / reason", "Human review", "Outcome"]} empty="No runs yet." rows={d.runs.map((r) => [
            when(r.created_at), r.agent_code, <span key="t" className="text-xs">{r.trigger}</span>, <StatusBadge key="s" s={r.status} />, <span key="m" className="text-xs">{r.mode}</span>, r.action ?? "—", r.confidence ? Number(r.confidence).toFixed(2) : "—",
            <span key="e" className="text-xs text-cloud/60">{r.denial_reason ?? r.evidence.join("; ")}</span>,
            r.review ? <StatusBadge key="rv" s={r.review} /> : ["proposed", "escalated"].includes(r.status) ? (
              <div key="rv" className="flex gap-1">
                <form action={review}>{hidden("run", r.id)}{hidden("decision", "accepted")}<Button variant="ghost">Accept</Button></form>
                <form action={review}>{hidden("run", r.id)}{hidden("decision", "rejected")}<Button variant="danger">Reject</Button></form>
              </div>) : null,
            r.outcome ? <StatusBadge key="o" s={r.outcome} /> : r.review ? (
              <form key="o" action={recordOutcome} className="grid min-w-56 gap-1 text-xs">{hidden("run", r.id)}
                <select name="result" aria-label={`Outcome for run ${r.id.slice(0, 8)}`} defaultValue={r.review === "rejected" ? "not_executed" : "succeeded"}>
                  {r.review === "accepted" && <><option value="succeeded">succeeded</option><option value="failed">failed</option></>}
                  <option value="not_executed">not executed</option><option value="superseded">superseded</option></select>
                {r.review === "accepted" && <input name="authorized_action" aria-label="Authorized action" placeholder="action run (e.g. plan_territory)" />}
                <input name="metric" aria-label="Improvement metric" placeholder="metric (optional)" />
                <div className="flex gap-1"><input name="baseline" aria-label="Baseline" placeholder="before" className="w-16!" /><input name="observed" aria-label="Observed" placeholder="after" className="w-16!" />
                  <select name="higher" aria-label="Higher is better" defaultValue="no"><option value="no">lower is better</option><option value="yes">higher is better</option></select></div>
                <input name="feedback" aria-label="Human feedback" placeholder="feedback" />
                <div className="flex gap-1"><select name="rating" aria-label="Rating" defaultValue=""><option value="">no rating</option><option value="1">helpful</option><option value="0">neutral</option><option value="-1">unhelpful</option></select><Button variant="ghost">Record outcome</Button></div>
              </form>) : null,
          ])} />
        </Card>
        <Card title="Performance by instruction version (B79)" label="recorded">
          <Table label="Agent performance" head={["Agent", "Version", "Mode", "Runs", "Recs", "Reviewed", "Accepted", "Rejected", "Outcomes", "Succeeded", "Failed", "Avg improvement", "Avg rating"]} empty="No runs yet."
            rows={d.perf.map((p) => [p.agent_code, p.instruction_version, <span key="m" className="text-xs">{p.mode}</span>, p.runs, p.recommendations, p.reviewed, p.accepted, p.rejected, p.outcomes, p.succeeded, p.outcome_failed, p.avg_improvement ?? "—", p.avg_rating ?? "—"])} />
          <p className="mt-2 text-xs text-cloud/50">Mode separates deterministic runs (simulated, deterministic_fallback) from live-model runs. No live model is connected, so every run here is deterministic.</p>
        </Card>
        <Card title="Improvement proposals" label="recorded">
          <form action={evaluateNow} className="mb-3"><Button variant="ghost">Evaluate now</Button></form>
          <Table label="Improvement proposals" head={["Created", "Agent", "Kind", "Version", "Rationale", "By", "Status", ""]} empty="No proposals. The evaluator runs on each daily close."
            rows={d.props.map((p) => [when(p.created_at), p.agent_code, p.kind, p.proposed_version ? `${p.from_version ?? "—"} → ${p.proposed_version}` : "—", <span key="r" className="text-xs">{p.rationale}</span>,
              <span key="b" className="text-xs">{p.proposed_by}</span>, <span key="s"><StatusBadge s={p.status} />{p.review_note && <div className="text-[11px] text-cloud/50">{p.review_note}</div>}</span>,
              p.status === "proposed" ? (
                <form key="a" action={reviewImprovement} className="flex gap-1">{hidden("id", p.id)}<input name="note" aria-label={`Review note for ${p.agent_code} proposal`} placeholder="review note" required className="w-28!" />
                  <Button variant="ghost" name="decision" value="approved">Approve</Button><Button variant="danger" name="decision" value="rejected">Reject</Button></form>)
              : p.status === "approved" && p.kind === "instructions" ? <form key="a" action={activateImprovement}>{hidden("id", p.id)}<Button>Activate {p.proposed_version}</Button></form> : null])} />
          <p className="mt-2 text-xs text-cloud/50">Only instructions change this way: a new version, approved by an owner or admin (MFA) who did not propose it. Governance findings go to the policy owner and are never activated here. Agents cannot change permissions, pricing, pay, payouts or governance.</p>
        </Card>
      </div>
    </>
  );
}
