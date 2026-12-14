"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { runGovernedAgent } from "@/server/services/agents";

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
      const [cc] = await q<{ cc: unknown }>("select public.command_center() cc");
      return runGovernedAgent(q, "SAGE", { organizationId: null, trigger: "schedule.daily", input: cc!.cc });
    });
    return `${code}: ${run.status}${run.denialReason ? ` — ${run.denialReason}` : ""}`;
  });
}
