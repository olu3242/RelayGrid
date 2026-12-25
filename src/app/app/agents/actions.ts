"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { runGovernedAgent } from "@/server/services/agents";
import { evaluateAndPropose } from "@/server/services/agent-improvement";

const P = "/app/agents";

export async function toggle(f: FormData) {
  return act(P, async () => {
    const enable = str(f, "enabled") === "yes";
    await asUser((q) => q("select public.set_agent_enabled($1, $2, $3)", [str(f, "code"), enable, str(f, "reason") || null]));
    return `${str(f, "code")} ${enable ? "enabled" : "killed"} (audited).`;
  });
}

export async function review(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.review_agent_run($1, $2)", [str(f, "run"), str(f, "decision")])); return "Review recorded."; });
}

/** On-demand run of read-only agents with inputs computed from live records. */
export async function runNow(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(["owner", "admin", "dispatcher", "finance"]);
    const code = str(f, "code");
    // command_center() authorizes the signed-in person (platform staff); read it as them, then run SAGE on the service path
    const briefing = code === "SAGE" ? (await asUser((q) => q<{ cc: unknown }>("select public.command_center() cc")))[0]!.cc : null;
    const run = await withService(actor, async (q) => {
      if (code === "FINN") {
        const [tb] = await q<{ net: string; unbalanced: string }>(`select coalesce((select sum(balance_cents) from public.trial_balance()),0) net,
          (select count(*) from public.journal_entries e where (select coalesce(sum(amount_cents),0) from public.journal_lines l where l.entry_id = e.id) <> 0) unbalanced`);
        return runGovernedAgent(q, "FINN", { organizationId: null, trigger: "schedule.daily", input: { trialBalanceCents: Number(tb!.net), unbalancedEntries: Number(tb!.unbalanced) } });
      }
      if (code === "PULSE") {
        const history = await q<{ date: string; zone: string; orders: number }>(`select (created_at at time zone 'America/Chicago')::date::text date, dropoff_postal_code zone, count(*)::int orders
          from public.delivery_orders where created_at > now() - interval '56 days' and status not in ('draft','quoted') and dropoff_postal_code is not null group by 1, 2`);
        return runGovernedAgent(q, "PULSE", { organizationId: null, trigger: "schedule.daily", input: { history } });
      }
      return runGovernedAgent(q, "SAGE", { organizationId: null, trigger: "schedule.daily", input: briefing });
    });
    return `${code}: ${run.status}${run.denialReason ? ` — ${run.denialReason}` : ""}`;
  });
}

/** B79: a person records what happened after a reviewed recommendation (WF21 outcome feedback). */
export async function recordOutcome(f: FormData) {
  return act(P, async () => {
    const opt = (k: string) => (f.get(k) ? String(f.get(k)).trim() : "") || null;
    const metric = opt("metric");
    await asUser((q) => q("select public.record_agent_outcome($1, $2)", [str(f, "run"), JSON.stringify({
      result_status: str(f, "result"), authorized_action: opt("authorized_action"), action_ref: opt("action_ref"),
      improvement_metric: metric, baseline: metric ? Number(opt("baseline")) : null, observed: metric ? Number(opt("observed")) : null,
      higher_is_better: metric ? opt("higher") === "yes" : null, human_feedback: opt("feedback"), rating: opt("rating") ? Number(opt("rating")) : null })]));
    return "Outcome recorded (audited).";
  });
}

/** B79: run the deterministic evaluator now (the worker also runs it on each daily close). */
export async function evaluateNow() {
  return act(P, async () => {
    const actor = await requirePlatformRole(["owner", "admin"]);
    const r = await withService(actor, (q) => evaluateAndPropose(q));
    return `Evaluated ${r.evaluated} agents: ${r.proposed.length} new proposal(s)${r.skipped_open.length ? `, ${r.skipped_open.length} already open` : ""}.`;
  });
}

export async function reviewImprovement(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.review_agent_improvement($1, $2, $3)", [str(f, "id"), str(f, "decision"), str(f, "note")]));
    return `Proposal ${str(f, "decision")} (audited).`;
  });
}

export async function activateImprovement(f: FormData) {
  return act(P, async () => {
    const [r] = await asUser((q) => q<{ v: string }>("select public.activate_agent_improvement($1) v", [str(f, "id")]));
    return `Instructions ${r!.v} are active (audited).`;
  });
}
