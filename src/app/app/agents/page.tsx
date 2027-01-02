import Link from "next/link";
import { asUser } from "@/server/auth";
import { FORBIDDEN_ACTIONS } from "@/domains/agents/runtime";
import { SWITCHES, switchMissing } from "@/server/connection-settings";
import { actions } from "@/server/services/agent-actions";
import { myWorkspaces } from "@/server/workspaces";
import { Badge, Button, Card, Flash, PageHeader, Stat, Stats, StatusBadge, Table, usd, when } from "../../_ui/ui";
import { checkNow, decide, decidePhoto, runTest, setBudget, stopAi } from "./ai-actions";
import { activateImprovement, evaluateNow, recordOutcome, review, reviewImprovement, runNow, toggle } from "./actions";

const FEATURES = ["ai_assistant", "ai_intake", "ai_drafts", "ai_photo_check", "ai_agents"] as const, FEATURE: Record<string, string> = { assistant: "Assistant", intake: "Orders from messages", drafts: "Drafts", photo_check: "Photo check", evaluation: "Answer test" };
type AiStatus = { on: Record<"ai_model" | (typeof FEATURES)[number], boolean>; budget: { budget_cents: number; spent_cents: number } | null; calls: { feature: string; n: number; failed: number; cents: number }[];
  test: { model: string; cases: number; passed: number; ok: boolean; created_at: string; detail: { name: string; must: boolean; ok: boolean; error: string | null }[] } | null };
export const maxDuration = 180;                                                  // the answer test runs ten cases at once

export default async function Agents({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    role: (await myWorkspaces(q)).find((w) => w.organization_kind === "platform" && w.enabled)?.role ?? "",
    ai: (await q<{ s: AiStatus }>("select public.ai_status() s"))[0]!.s, pending: await actions(q, true), past: await actions(q, false),
    photos: await q<{ id: string; ref: string; verdict: string; what: string; created_at: Date }>(`select c.evidence_id::text id, coalesce(o.merchant_reference, left(o.id::text, 8)) ref, c.verdict, coalesce(c.what, '') what, c.created_at
      from public.photo_checks c join public.delivery_orders o on o.id = c.order_id where c.verdict in ('unclear','problem') and c.decision is null order by c.created_at desc limit 20`),
    defs: await q<{ code: string; name: string; responsibility: string; capabilities: string[]; triggers: string[]; confidence_threshold: string; max_cost_cents: number; max_retries: number; enabled: boolean; kill_reason: string | null }>(
      "select code, name, responsibility, capabilities, triggers, confidence_threshold, max_cost_cents, max_retries, enabled, kill_reason from public.agent_definitions order by code"),
    runs: await q<{ id: string; agent_code: string; trigger: string; status: string; mode: string; action: string | null; confidence: string | null; evidence: string[]; denial_reason: string | null; created_at: Date; review: string | null; outcome: string | null }>(
      "select r.id::text, agent_code, trigger, status, mode, action, confidence, evidence, denial_reason, created_at, (select decision from public.agent_run_reviews v where v.run_id = r.id) review, (select result_status from public.agent_run_outcomes o where o.run_id = r.id) outcome from public.agent_runs r order by created_at desc limit 40"),
    perf: await q<{ agent_code: string; instruction_version: string; mode: string; runs: number; recommendations: number; reviewed: number; accepted: number; rejected: number; outcomes: number; succeeded: number; outcome_failed: number; avg_improvement: string | null; avg_rating: string | null }>(
      "select agent_code, instruction_version, mode, runs, recommendations, reviewed, accepted, rejected, outcomes, succeeded, outcome_failed, avg_improvement, avg_rating from public.agent_performance order by agent_code, instruction_version, mode"),
    props: await q<{ id: string; agent_code: string; kind: string; from_version: string | null; proposed_version: string | null; rationale: string; status: string; proposed_by: string; review_note: string | null; created_at: Date }>(
      "select id::text, agent_code, kind, from_version, proposed_version, rationale, status, proposed_by, review_note, created_at from public.agent_improvement_proposals order by created_at desc limit 20"),
  }));
  const ops = ["owner", "admin", "dispatcher"].includes(d.role), owner = ["owner", "admin"].includes(d.role), ai = d.ai, missing = switchMissing("ai_model"), names = Object.fromEntries(d.defs.map((x) => [x.code, x.name]));
  const waiting = d.pending.length + d.photos.length, tested = !!ai.test?.ok && ai.test.model === process.env.INFERENCE_MODEL, budget = (ai.budget?.budget_cents ?? 0) > 0, features = FEATURES.filter((k) => ai.on[k]);
  const live = missing.length === 0 && ai.on.ai_model, ready = live && budget && tested && features.length > 0;
  const settings = (text: string) => <Link href="/app/settings" className="inline-flex min-h-9 items-center rounded-lg border border-cloud/20 px-3 text-sm font-semibold hover:bg-cloud/10">{text}</Link>;
  const steps = [
    { name: "Connect an AI account", done: missing.length === 0, says: missing.length ? `Missing in the hosting settings: ${missing.join(", ")}.` : "The account and its prices are set.", act: null },
    { name: "Set this month’s budget", done: budget, says: budget ? `${usd(ai.budget!.budget_cents)} approved. AI stops when it is used up. Each month needs a new one.` : "AI cannot spend more than this. Each month needs a new one.",
      act: d.role === "owner" ? <form action={setBudget} className="flex flex-wrap items-end gap-2"><label className="max-w-40">Budget in $<input name="dollars" type="number" min={5} max={1000} step={1} required defaultValue={budget ? ai.budget!.budget_cents / 100 : ""} /></label><Button variant="ghost">Save budget</Button></form> : <p className="text-sm text-quiet">The owner sets this.</p> },
    { name: "Turn on the AI model", done: ai.on.ai_model, says: "The main switch. Turning it off stops all AI at once; everything else goes on.", act: settings("Open Settings") },
    { name: "Run the answer test", done: tested, says: ai.test ? `${ai.test.passed} of ${ai.test.cases} right on ${when(ai.test.created_at)}${ai.test.ok ? "" : ", not enough to start"}${ai.test.model === process.env.INFERENCE_MODEL || missing.length ? "" : ", with another model"}.` : "Ten made-up cases with known answers. Usually costs less than a dollar. No feature starts before it passes.",
      act: <div className="grid gap-2">{owner && missing.length === 0 && ai.on.ai_model && <form action={runTest}><Button variant="ghost">{ai.test ? "Run it again" : "Run the test"}</Button></form>}
        {ai.test && <details className="text-sm"><summary className="cursor-pointer text-quiet">Results</summary><ul className="mt-2 space-y-1">{ai.test.detail.map((c) => <li key={c.name}><Badge tone={c.ok ? "good" : "bad"}>{c.ok ? "right" : "wrong"}</Badge> {c.name}{c.must && " (must be right)"}{c.error && <span className="text-quiet">: {c.error}</span>}</li>)}</ul></details>}</div> },
    { name: "Turn on what you want", done: features.length > 0, says: features.length ? `On: ${features.map((k) => SWITCHES[k].name).join(", ")}.` : "Assistant answers, orders from messages, drafts, photo check and the background agents each have a switch.", act: settings("Choose in Settings") },
  ];
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Agents" subtitle="Eight agents watch the work and suggest. People decide. Prices, courier pay and money stay under fixed rules.">
        <Badge tone={live ? "good" : "muted"}>{live ? "AI is on" : "AI is off: fixed rules"}</Badge>
        {ai.on.ai_model && ops && <form action={stopAi}><Button variant="danger">Stop all AI</Button></form>}
      </PageHeader>
      <Flash sp={sp} />
      <div className="grid gap-4">
        <Card title="Waiting for you" note={waiting ? `${waiting} open` : "nothing open"} className="scroll-mt-28" label="recorded"><div id="waiting" className="scroll-mt-28" />
          {!waiting && <p className="text-sm text-quiet">No suggestion waits. Ask the <Link href="/app/assistant" className="text-accent underline underline-offset-4">assistant</Link> what to do next.</p>}
          <ul className="grid gap-3">{d.pending.map((a) => <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cloud/10 p-4">
            <div className="min-w-0 flex-1"><p className="font-semibold">{a.title}</p><p className="mt-1 text-sm text-soft">{a.reason}</p><p className="mt-1 text-xs text-quiet">{names[a.agent_code] ?? a.agent_code}, {when(a.created_at)}</p></div>
            {ops && <div className="flex gap-2">{a.kind === "reply_support" ? <Link href="/app/ops" className="inline-flex min-h-9 items-center rounded-lg border border-cloud/20 px-3 text-sm font-semibold hover:bg-cloud/10">Check the reply</Link>
              : <form action={decide}>{hidden("id", a.id)}{hidden("decision", "yes")}<Button aria-label={`Do it: ${a.title}`}>Do it</Button></form>}
              <form action={decide}>{hidden("id", a.id)}{hidden("decision", "no")}<Button variant="ghost" aria-label={`No: ${a.title}`}>No</Button></form></div>}</li>)}
            {d.photos.map((p) => <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cloud/10 p-4">
              <div className="min-w-0 flex-1"><p className="font-semibold">{p.verdict === "problem" ? "Look at this photo" : "Unclear photo"}: order {p.ref}</p><p className="mt-1 text-sm text-soft">{p.what}</p><p className="mt-1 text-xs text-quiet">{when(p.created_at)}. The delivery went on as usual.</p></div>
              <div className="flex gap-2"><a href={`/app/orders/photo/${p.id}`} target="_blank" rel="noopener" className="inline-flex min-h-9 items-center rounded-lg border border-cloud/20 px-3 text-sm font-semibold hover:bg-cloud/10">Open photo<span className="sr-only"> (new window)</span></a>
                <form action={decidePhoto}>{hidden("id", p.id)}{hidden("decision", "fine")}<Button variant="ghost">It is fine</Button></form><form action={decidePhoto}>{hidden("id", p.id)}{hidden("decision", "problem")}<Button variant="danger">It is a problem</Button></form></div></li>)}</ul>
          {ai.on.ai_photo_check && ops && <form action={checkNow} className="mt-3"><Button variant="ghost">Check new photos now</Button></form>}
        </Card>
        <Card title="Set up the AI" fold={ready} note={ready ? "ready" : `step ${steps.findIndex((x) => !x.done) + 1} of ${steps.length}`} label="recorded">
          <ol className="divide-y divide-cloud/10">{steps.map((x, i) => <li key={x.name} className="grid gap-2 py-4 first:pt-0 last:pb-0 lg:grid-cols-2 lg:items-center">
            <div><p className="font-semibold">{i + 1}. {x.name} <Badge tone={x.done ? "good" : "muted"}>{x.done ? "done" : "to do"}</Badge></p><p className="mt-1 text-sm text-soft">{x.says}</p></div><div>{x.act}</div></li>)}</ol>
        </Card>
        {(ai.calls.length > 0 || ai.budget) && <Card title="What the AI costs" label="recorded">
          <Stats label="AI spending">
            <Stat label="Budget this month" value={usd(ai.budget?.budget_cents ?? 0)} /><Stat label="Used" value={usd(ai.budget?.spent_cents ?? 0)} hint="rounded up, one cent per request at least" tone={ai.budget && ai.budget.spent_cents >= ai.budget.budget_cents * 0.8 ? "warn" : "default"} />
            <Stat label="Requests in 30 days" value={ai.calls.reduce((n, c) => n + c.n, 0)} /><Stat label="Without an answer" value={ai.calls.reduce((n, c) => n + c.failed, 0)} /></Stats>
          <div className="mt-4"><Table label="AI requests by feature" head={["Feature", "Requests", "Without an answer", "Cost"]} empty="No requests yet." rows={ai.calls.map((c) => [FEATURE[c.feature] ?? c.feature, c.n, c.failed, usd(c.cents)])} /></div>
        </Card>}
        {d.past.length > 0 && <Card title="Decided suggestions" fold note={`last ${d.past.length}`} label="recorded">
          <Table label="Decided suggestions" head={["Suggestion", "Decision", "By", "What happened"]} rows={d.past.map((a) => [a.title, <StatusBadge key="s" s={a.status} />, a.who ?? "—", <span key="r" className="text-soft">{a.result ?? "—"}</span>])} /></Card>}
        <Card title="Roster & kill switches" note={`${d.defs.filter((a) => a.enabled).length} of ${d.defs.length} on`} fold label="recorded">
          <Table head={["Agent", "Responsibility", "Capabilities", "Triggers", "Conf. ≥", "Cost cap", "State", ""]} rows={d.defs.map((a) => [
            <span key="c" className="font-display font-semibold">{a.code}</span>, <span key="r" className="text-soft">{a.name} — {a.responsibility}</span>,
            <span key="cap" className="text-xs text-quiet">{a.capabilities.join(", ")}</span>, <span key="t" className="text-xs text-quiet">{a.triggers.join(", ")}</span>,
            Number(a.confidence_threshold).toFixed(2), `${a.max_cost_cents}¢`,
            a.enabled ? <Badge key="s" tone="good">enabled</Badge> : <span key="s"><Badge tone="bad">killed</Badge><div className="text-2xs text-quiet">{a.kill_reason}</div></span>,
            <div key="a" className="flex gap-1">
              <form action={toggle} className="flex gap-1">{hidden("code", a.code)}{hidden("enabled", a.enabled ? "no" : "yes")}{a.enabled && <input name="reason" placeholder="kill reason" required className="w-32!" />}<Button variant={a.enabled ? "danger" : "primary"}>{a.enabled ? "Kill" : "Enable"}</Button></form>
              {["SAGE", "FINN", "PULSE"].includes(a.code) && <form action={runNow}>{hidden("code", a.code)}<Button variant="ghost">Run</Button></form>}
            </div>,
          ])} />
          <p className="mt-3 text-xs text-quiet">Forbidden for every agent (enforced in runtime and by a database constraint): {FORBIDDEN_ACTIONS.join(", ")}.</p>
        </Card>
        <Card title="Run history (append-only)" fold note={d.runs.length ? `last ${d.runs.length}` : "none yet"} label="recorded">
          <Table head={["When", "Agent", "Trigger", "Status", "Mode", "Proposal", "Conf.", "Evidence / reason", "Human review", "Outcome"]} empty="No runs yet." rows={d.runs.map((r) => [
            when(r.created_at), r.agent_code, <span key="t" className="text-xs">{r.trigger}</span>, <StatusBadge key="s" s={r.status} />, <span key="m" className="text-xs">{r.mode}</span>, r.action ?? "—", r.confidence ? Number(r.confidence).toFixed(2) : "—",
            <span key="e" className="text-xs text-quiet">{r.denial_reason ?? r.evidence.join("; ")}</span>,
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
        <Card title="Performance by instruction version (B79)" fold label="recorded">
          <Table label="Agent performance" head={["Agent", "Version", "Mode", "Runs", "Recs", "Reviewed", "Accepted", "Rejected", "Outcomes", "Succeeded", "Failed", "Avg improvement", "Avg rating"]} empty="No runs yet."
            rows={d.perf.map((p) => [p.agent_code, p.instruction_version, <span key="m" className="text-xs">{p.mode}</span>, p.runs, p.recommendations, p.reviewed, p.accepted, p.rejected, p.outcomes, p.succeeded, p.outcome_failed, p.avg_improvement ?? "—", p.avg_rating ?? "—"])} />
          <p className="mt-2 text-xs text-quiet">Mode separates deterministic runs (simulated, deterministic_fallback) from live-model runs.</p>
        </Card>
        <Card title="Improvement proposals" fold label="recorded">
          <form action={evaluateNow} className="mb-3"><Button variant="ghost">Evaluate now</Button></form>
          <Table label="Improvement proposals" head={["Created", "Agent", "Kind", "Version", "Rationale", "By", "Status", ""]} empty="No proposals. The evaluator runs on each daily close."
            rows={d.props.map((p) => [when(p.created_at), p.agent_code, p.kind, p.proposed_version ? `${p.from_version ?? "—"} → ${p.proposed_version}` : "—", <span key="r" className="text-xs">{p.rationale}</span>,
              <span key="b" className="text-xs">{p.proposed_by}</span>, <span key="s"><StatusBadge s={p.status} />{p.review_note && <div className="text-2xs text-quiet">{p.review_note}</div>}</span>,
              p.status === "proposed" ? (
                <form key="a" action={reviewImprovement} className="flex gap-1">{hidden("id", p.id)}<input name="note" aria-label={`Review note for ${p.agent_code} proposal`} placeholder="review note" required className="w-28!" />
                  <Button variant="ghost" name="decision" value="approved">Approve</Button><Button variant="danger" name="decision" value="rejected">Reject</Button></form>)
              : p.status === "approved" && p.kind === "instructions" ? <form key="a" action={activateImprovement}>{hidden("id", p.id)}<Button>Activate {p.proposed_version}</Button></form> : null])} />
          <p className="mt-2 text-xs text-quiet">Only instructions change this way: a new version, approved by an owner or admin (MFA) who did not propose it. Governance findings go to the policy owner and are never activated here. Agents cannot change permissions, pricing, pay, payouts or governance.</p>
        </Card>
      </div>
    </>
  );
}
