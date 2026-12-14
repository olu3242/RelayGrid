import { runAgent, type AgentBrain, type AgentContext, type AgentDefinition, type AgentRunRecord, type Capability } from "@/domains/agents/runtime";
import { SIMULATED_BRAINS } from "@/domains/agents/registry";
import type { Q } from "../db";

/** Load the agent definition from the DB (source of truth for kill switch + grants). */
export async function loadAgent(q: Q, code: string): Promise<(AgentDefinition & { enabled: boolean }) | null> {
  const [d] = await q<{ code: string; name: string; responsibility: string; capabilities: string[]; triggers: string[]; confidence_threshold: string;
    max_cost_cents: number; max_retries: number; policy_version: string; enabled: boolean }>("select * from public.agent_definitions where code = $1", [code]);
  if (!d) return null;
  return { code: d.code, name: d.name, responsibility: d.responsibility, capabilities: d.capabilities as Capability[], triggers: d.triggers,
    confidenceThreshold: Number(d.confidence_threshold), maxCostCents: d.max_cost_cents, maxRetries: d.max_retries, policyVersion: d.policy_version, enabled: d.enabled };
}

/** Run a governed agent (simulated brain unless a live model is explicitly configured — currently NOT_TESTED / disabled). */
export async function runGovernedAgent(q: Q, code: string, ctx: Omit<AgentContext, "now">, brain?: AgentBrain): Promise<AgentRunRecord & { runId: string }> {
  const def = await loadAgent(q, code);
  if (!def) throw new Error(`unknown agent ${code}`);
  const b = brain ?? SIMULATED_BRAINS[code];
  if (!b) throw new Error(`no simulated brain for ${code}`);
  let runId = "";
  const rec = await runAgent(def, { ...ctx, now: new Date() }, b, {
    isKilled: () => !def.enabled,
    mode: "simulated",
    record: async (r) => {
      const [row] = await q<{ id: string }>("select public.record_agent_run($1)::text id", [JSON.stringify({
        agent: r.agent, trigger: r.trigger, organization_id: r.organizationId, status: r.status, mode: r.mode, action: r.proposal?.action ?? null,
        capability: r.proposal?.capability ?? null, confidence: r.proposal?.confidence ?? null, proposal: r.proposal?.payload ?? null,
        evidence: r.proposal?.evidence ?? [], denial_reason: r.denialReason ?? null, attempts: r.attempts, cost_cents: r.proposal?.estimatedCostCents ?? 0,
        started_at: r.startedAt, finished_at: r.finishedAt,
      })]);
      runId = row!.id;
    },
  });
  return { ...rec, runId };
}
