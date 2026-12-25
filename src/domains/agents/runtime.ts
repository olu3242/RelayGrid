import { z } from "zod";

/**
 * B15 governed agent runtime. Agents PROPOSE; deterministic services decide and execute through guarded RPCs.
 * Governance: kill switch, capability allow-list, tenant scope, input/output validation, confidence threshold with
 * human escalation, per-run cost and retry limits, decision evidence, append-only execution history.
 * Hard denials (never executable by any agent): pricing-policy changes, financial transfers, self-modifying policy.
 */
export const CAPABILITIES = [
  "read.orders", "read.routes", "read.couriers", "read.ledger", "read.exceptions", "read.metrics", "read.prospects",
  "propose.route_plan", "propose.courier_ranking", "propose.recovery", "propose.message_draft", "propose.forecast",
  "propose.reconciliation", "propose.merchant_followup",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const FORBIDDEN_ACTIONS = ["pricing_policy.change", "ledger.transfer", "payout.execute", "agent_policy.modify", "dispatch.live"] as const;

export interface AgentDefinition {
  code: string;
  name: string;
  responsibility: string;
  capabilities: Capability[];
  triggers: string[]; // outbox topics / schedules
  confidenceThreshold: number; // below -> escalate to human
  maxCostCents: number; // per run
  maxRetries: number;
  policyVersion: string;
}

export interface AgentProposal {
  action: string;
  capability: Capability;
  payload: unknown;
  confidence: number;
  evidence: string[];
  estimatedCostCents: number;
}

export type RunStatus = "proposed" | "escalated" | "denied" | "failed" | "killed";
export interface AgentRunRecord {
  agent: string; trigger: string; organizationId: string | null; status: RunStatus; proposal: AgentProposal | null;
  denialReason?: string; attempts: number; mode: "simulated" | "live_model"; startedAt: string; finishedAt: string;
}

export interface AgentContext { organizationId: string | null; trigger: string; input: unknown; now: Date }
export type AgentBrain = (def: AgentDefinition, ctx: AgentContext) => Promise<AgentProposal> | AgentProposal;

export interface RuntimeDeps {
  isKilled(agent: string): Promise<boolean> | boolean;
  record(run: AgentRunRecord): Promise<void> | void;
  mode: "simulated" | "live_model";
}

const ProposalSchema = z.object({
  action: z.string().min(1).max(80),
  capability: z.enum(CAPABILITIES),
  payload: z.unknown(),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string().max(500)).min(1, "decision evidence required").max(50),
  estimatedCostCents: z.number().int().min(0),
});

export async function runAgent(def: AgentDefinition, ctx: AgentContext, brain: AgentBrain, deps: RuntimeDeps): Promise<AgentRunRecord> {
  const started = new Date().toISOString();
  const base = { agent: def.code, trigger: ctx.trigger, organizationId: ctx.organizationId, mode: deps.mode, startedAt: started };
  const finish = async (r: Omit<AgentRunRecord, keyof typeof base | "finishedAt">) => {
    const rec: AgentRunRecord = { ...base, ...r, finishedAt: new Date().toISOString() };
    await deps.record(rec);
    return rec;
  };
  if (await deps.isKilled(def.code)) return finish({ status: "killed", proposal: null, denialReason: "kill switch engaged", attempts: 0 });
  if (!def.triggers.includes(ctx.trigger)) return finish({ status: "denied", proposal: null, denialReason: `trigger ${ctx.trigger} not subscribed`, attempts: 0 });
  let attempts = 0, lastError = "";
  while (attempts <= def.maxRetries) {
    attempts++;
    try {
      const parsed = ProposalSchema.safeParse(await brain(def, ctx));
      if (!parsed.success) throw new Error(`invalid proposal: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      const p = parsed.data as AgentProposal;
      if ((FORBIDDEN_ACTIONS as readonly string[]).some((f) => p.action === f || p.action.startsWith(`${f}.`)))
        return finish({ status: "denied", proposal: p, denialReason: `action ${p.action} is forbidden for all agents`, attempts });
      if (!def.capabilities.includes(p.capability))
        return finish({ status: "denied", proposal: p, denialReason: `capability ${p.capability} not granted to ${def.code}`, attempts });
      if (p.estimatedCostCents > def.maxCostCents)
        return finish({ status: "denied", proposal: p, denialReason: `cost ${p.estimatedCostCents}c exceeds limit ${def.maxCostCents}c`, attempts });
      if (p.confidence < def.confidenceThreshold) return finish({ status: "escalated", proposal: p, attempts, denialReason: `confidence ${p.confidence} below ${def.confidenceThreshold}` });
      return finish({ status: "proposed", proposal: p, attempts });
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return finish({ status: "failed", proposal: null, denialReason: `retry limit reached: ${lastError}`, attempts });
}
