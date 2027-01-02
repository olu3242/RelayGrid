import { runAgent, type AgentBrain, type AgentContext, type AgentDefinition, type AgentRunRecord, type Capability } from "@/domains/agents/runtime";
import { SIMULATED_BRAINS } from "@/domains/agents/registry";
import { EVENT_MATRIX, type AgentEvent } from "@/domains/agents/events";
import { governedBrain, inferenceFromEnv, type InferenceConfig, type RunMeta } from "../adapters/inference";
import type { Q } from "../db";

/** Load the agent definition from the DB (source of truth for kill switch + grants). */
export async function loadAgent(q: Q, code: string): Promise<(AgentDefinition & { enabled: boolean }) | null> {
  const [d] = await q<{ code: string; name: string; responsibility: string; capabilities: string[]; triggers: string[]; confidence_threshold: string;
    max_cost_cents: number; max_retries: number; policy_version: string; enabled: boolean }>("select * from public.agent_definitions where code = $1", [code]);
  if (!d) return null;
  return { code: d.code, name: d.name, responsibility: d.responsibility, capabilities: d.capabilities as Capability[], triggers: d.triggers,
    confidenceThreshold: Number(d.confidence_threshold), maxCostCents: d.max_cost_cents, maxRetries: d.max_retries, policyVersion: d.policy_version, enabled: d.enabled };
}

export interface GovernedOptions { brain?: AgentBrain; inference?: InferenceConfig; eventType?: AgentEvent }

/**
 * Run a governed agent. With an explicit brain (tests, recovery) the run is "simulated". Otherwise the deterministic
 * brain is wrapped by the inference adapter, which is disabled by default -> mode "deterministic_fallback" + reason.
 */
export async function runGovernedAgent(q: Q, code: string, ctx: Omit<AgentContext, "now">, opts: AgentBrain | GovernedOptions = {}): Promise<AgentRunRecord & { runId: string; meta: RunMeta }> {
  const o: GovernedOptions = typeof opts === "function" ? { brain: opts } : opts;
  const def = await loadAgent(q, code);
  if (!def) throw new Error(`unknown agent ${code}`);
  const base = SIMULATED_BRAINS[code];
  let brain: AgentBrain, meta: RunMeta;
  if (o.brain) { brain = o.brain; meta = { mode: "simulated", costCents: 0 }; }
  else {
    if (!base) throw new Error(`no deterministic brain for ${code}`);
    const [ins] = await q<{ version: string; instructions: string }>("select version, instructions from public.agent_instruction_versions where agent_code = $1 and status = 'active'", [code]);
    ({ brain, meta } = governedBrain(base, o.inference ?? inferenceFromEnv(), ins ? { version: ins.version, text: ins.instructions } : null,
      async (cents) => (await q<{ ok: boolean }>("select case when app_private.switch_on('ai_agents') then public.reserve_inference_spend($1) else false end ok", [cents]))[0]!.ok,
      (reserved, actual) => q("select public.settle_inference_spend($1, $2)", [reserved, actual])));
  }
  let runId = "";
  const rec = await runAgent(def, { ...ctx, now: new Date() }, brain, {
    isKilled: () => !def.enabled,
    mode: "simulated",
    record: async (r) => {
      const [row] = await q<{ id: string }>("select public.record_agent_run($1)::text id", [JSON.stringify({
        agent: r.agent, trigger: r.trigger, organization_id: r.organizationId, status: r.status, mode: meta.mode, action: r.proposal?.action ?? null,
        capability: r.proposal?.capability ?? null, confidence: r.proposal?.confidence ?? null, proposal: r.proposal?.payload ?? null,
        evidence: r.proposal?.evidence ?? [], denial_reason: r.denialReason ?? null, attempts: r.attempts, cost_cents: meta.costCents || (r.proposal?.estimatedCostCents ?? 0),
        started_at: r.startedAt, finished_at: r.finishedAt, instruction_version: meta.instructionVersion ?? null,
        fallback_reason: meta.fallbackReason ?? null, event_type: o.eventType ?? null,
      })]);
      runId = row!.id;
    },
  });
  return { ...rec, mode: meta.mode === "live_model" ? "live_model" : "simulated", runId, meta };
}

/** Route a business event to its agent per the matrix (B30). */
export function runAgentForEvent(q: Q, event: AgentEvent, organizationId: string | null, input: unknown, inference?: InferenceConfig) {
  return runGovernedAgent(q, EVENT_MATRIX[event].agent, { organizationId, trigger: event, input }, { inference, eventType: event });
}
