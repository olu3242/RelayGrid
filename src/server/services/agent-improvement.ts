import { EVALUATOR_VERSION, evaluateAgent, type AgentPerformance, type Finding } from "@/domains/agents/improvement";
import type { Q } from "../db";

/**
 * B79 Observe -> Evaluate -> Recommend. Reads recorded performance for each agent's active instruction version, runs the
 * deterministic evaluator and files proposals (one open proposal per agent and kind). Review and activation are human-only
 * RPCs (review_agent_improvement, activate_agent_improvement).
 */
export async function evaluateAndPropose(q: Q): Promise<{ evaluated: number; proposed: Finding[]; skipped_open: string[] }> {
  const active = await q<{ agent_code: string; version: string; instructions: string }>(
    "select agent_code, version, instructions from public.agent_instruction_versions where status = 'active' order by agent_code");
  const perf = await q<AgentPerformance>("select * from public.agent_performance");
  const open = new Set((await q<{ k: string }>("select agent_code || ':' || kind k from public.agent_improvement_proposals where status in ('proposed','approved')")).map((r) => r.k));
  const proposed: Finding[] = [], skipped: string[] = [];
  for (const a of active) {
    const notes = (await q<{ n: string }>(`select n from (
        select v.note n, v.created_at at from public.agent_run_reviews v join public.agent_runs r on r.id = v.run_id
          where r.agent_code = $1 and r.instruction_version = $2 and v.decision = 'rejected' and v.note is not null
        union all
        select o.human_feedback, o.recorded_at from public.agent_run_outcomes o
          where o.agent_code = $1 and o.instruction_version = $2 and o.human_feedback is not null and (o.result_status = 'failed' or o.rating = -1)
      ) x order by at desc limit 20`, [a.agent_code, a.version])).map((r) => r.n);
    for (const f of evaluateAgent(a.agent_code, a.version, a.instructions, perf, notes)) {
      if (open.has(`${f.agent}:${f.kind}`)) { skipped.push(`${f.agent}:${f.kind}`); continue; }
      await q("select public.propose_agent_improvement($1, $2, $3, $4, $5, $6)",
        [f.agent, f.kind, f.instructions ?? null, f.rationale, JSON.stringify(f.evaluation), `evaluator:${EVALUATOR_VERSION}`]);
      proposed.push(f);
    }
  }
  return { evaluated: active.length, proposed, skipped_open: skipped };
}
