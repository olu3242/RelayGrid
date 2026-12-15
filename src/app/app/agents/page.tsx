import { asUser } from "@/server/auth";
import { FORBIDDEN_ACTIONS } from "@/domains/agents/runtime";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { review, runNow, toggle } from "./actions";

export default async function Agents({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    defs: await q<{ code: string; name: string; responsibility: string; capabilities: string[]; triggers: string[]; confidence_threshold: string; max_cost_cents: number; max_retries: number; enabled: boolean; kill_reason: string | null }>(
      "select code, name, responsibility, capabilities, triggers, confidence_threshold, max_cost_cents, max_retries, enabled, kill_reason from public.agent_definitions order by code"),
    runs: await q<{ id: string; agent_code: string; trigger: string; status: string; mode: string; action: string | null; confidence: string | null; evidence: string[]; denial_reason: string | null; created_at: Date; review: string | null }>(
      "select r.id::text, agent_code, trigger, status, mode, action, confidence, evidence, denial_reason, created_at, (select decision from public.agent_run_reviews v where v.run_id = r.id) review from public.agent_runs r order by created_at desc limit 40"),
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
          <Table head={["When", "Agent", "Trigger", "Status", "Proposal", "Conf.", "Evidence / reason", "Human review"]} empty="No runs yet." rows={d.runs.map((r) => [
            when(r.created_at), r.agent_code, <span key="t" className="text-xs">{r.trigger}</span>, <StatusBadge key="s" s={r.status} />, r.action ?? "—", r.confidence ? Number(r.confidence).toFixed(2) : "—",
            <span key="e" className="text-xs text-cloud/60">{r.denial_reason ?? r.evidence.join("; ")}</span>,
            r.review ? <StatusBadge key="rv" s={r.review} /> : ["proposed", "escalated"].includes(r.status) ? (
              <div key="rv" className="flex gap-1">
                <form action={review}>{hidden("run", r.id)}{hidden("decision", "accepted")}<Button variant="ghost">Accept</Button></form>
                <form action={review}>{hidden("run", r.id)}{hidden("decision", "rejected")}<Button variant="danger">Reject</Button></form>
              </div>) : null,
          ])} />
        </Card>
      </div>
    </>
  );
}
