import type { AgentBrain, AgentDefinition } from "./runtime";
import { recommendRecovery, type ExceptionKind } from "../recovery/recommend";
import { forecastDemand } from "../network/intelligence";

/** Internal agent roster (B15). Names are the proposed internal roster; reconcile with any approved naming (D-015). */
export const AGENTS: AgentDefinition[] = [
  { code: "ATLAS", name: "Route planning", responsibility: "Propose route plans for ready orders", capabilities: ["read.orders", "propose.route_plan"], triggers: ["order.status_changed", "schedule.planning"], confidenceThreshold: 0.7, maxCostCents: 50, maxRetries: 2, policyVersion: "agent-policy-v1" },
  { code: "PULSE", name: "Demand & capacity", responsibility: "Forecast demand and flag capacity gaps", capabilities: ["read.orders", "read.couriers", "propose.forecast"], triggers: ["schedule.daily", "capacity.shortage"], confidenceThreshold: 0.6, maxCostCents: 50, maxRetries: 2, policyVersion: "agent-policy-v1" },
  { code: "RELAY", name: "Dispatch coordination", responsibility: "Rank eligible couriers for planned routes", capabilities: ["read.routes", "read.couriers", "propose.courier_ranking"], triggers: ["route.planned", "offer.expired", "offer.rejected"], confidenceThreshold: 0.75, maxCostCents: 50, maxRetries: 2, policyVersion: "agent-policy-v1" },
  { code: "GUARDIAN", name: "Policy & risk", responsibility: "Review proposals against hard policy; flag risk", capabilities: ["read.orders", "read.exceptions", "read.metrics"], triggers: ["agent.proposal", "exception.opened", "route.contribution_shortfall", "route.economics_deferred", "route.economics_rejected"], confidenceThreshold: 0.9, maxCostCents: 20, maxRetries: 1, policyVersion: "agent-policy-v1" },
  { code: "CLARA", name: "Support", responsibility: "Draft merchant/customer communications (capture-only)", capabilities: ["read.orders", "read.exceptions", "propose.message_draft"], triggers: ["exception.opened", "order.status_changed"], confidenceThreshold: 0.8, maxCostCents: 30, maxRetries: 2, policyVersion: "agent-policy-v1" },
  { code: "FINN", name: "Financial reconciliation", responsibility: "Check ledger invariants; propose investigations", capabilities: ["read.ledger", "propose.reconciliation"], triggers: ["schedule.daily", "settlement.batch", "finance.reconciliation_difference"], confidenceThreshold: 0.95, maxCostCents: 20, maxRetries: 1, policyVersion: "agent-policy-v1" },
  { code: "SAGE", name: "Business intelligence", responsibility: "Summarize KPIs for founder briefings", capabilities: ["read.metrics", "read.orders", "read.ledger"], triggers: ["schedule.daily", "schedule.weekly", "operations.day_closed"], confidenceThreshold: 0.6, maxCostCents: 30, maxRetries: 2, policyVersion: "agent-policy-v1" },
  { code: "NEXUS", name: "Merchant onboarding & retention", responsibility: "Propose follow-ups for prospects and at-risk merchants", capabilities: ["read.prospects", "propose.merchant_followup", "propose.message_draft"], triggers: ["schedule.daily", "prospect.created"], confidenceThreshold: 0.7, maxCostCents: 30, maxRetries: 2, policyVersion: "agent-policy-v1" },
];

export const agentByCode = (code: string) => AGENTS.find((a) => a.code === code);

/**
 * Deterministic local simulator brains (no model calls). Clearly labelled "simulated" in run records.
 * A live-model brain can be plugged in behind the same runtime once credentials and evaluation exist (NOT_TESTED).
 */
export const SIMULATED_BRAINS: Record<string, AgentBrain> = {
  CLARA: (_d, ctx) => {
    const i = ctx.input as { kind?: string; orderRef?: string };
    return { action: "message.draft", capability: "propose.message_draft", confidence: 0.85, estimatedCostCents: 0,
      payload: { channel: "email", status: "draft_capture_only", body: `Update on ${i.orderRef ?? "your delivery"}: we are resolving a ${i.kind ?? "delivery"} issue and will confirm a new ETA shortly.` },
      evidence: [`exception kind ${i.kind}`, "template v1"] };
  },
  GUARDIAN: (_d, ctx) => {
    const i = ctx.input as { proposedAction?: string };
    const risky = /pricing|transfer|payout|policy/.test(i.proposedAction ?? "");
    return { action: risky ? "risk.flag" : "risk.clear", capability: "read.metrics", confidence: 0.95, estimatedCostCents: 0, payload: { risky }, evidence: [`reviewed ${i.proposedAction}`] };
  },
  PULSE: (_d, ctx) => {
    const i = ctx.input as { history: { date: string; zone: string; orders: number }[] };
    const f = forecastDemand(i.history ?? [], 7);
    return { action: "forecast.publish", capability: "propose.forecast", confidence: f.confidence, estimatedCostCents: 0, payload: f, evidence: [`${i.history?.length ?? 0} historical rows`, "weekday-seasonal exponential smoothing"] };
  },
  RELAY: (_d, ctx) => {
    const i = ctx.input as { ranked: { userId: string; eligible: boolean; score: number }[] };
    const top = (i.ranked ?? []).filter((r) => r.eligible);
    return { action: "dispatch.recommend", capability: "propose.courier_ranking", confidence: top.length ? 0.8 : 0.3, estimatedCostCents: 0,
      payload: { recommended: top.slice(0, 3).map((r) => r.userId) }, evidence: top.length ? top.slice(0, 3).map((r) => `${r.userId} score ${r.score}`) : ["no eligible couriers"] };
  },
  FINN: (_d, ctx) => {
    const i = ctx.input as { trialBalanceCents: number; unbalancedEntries: number };
    const ok = i.trialBalanceCents === 0 && i.unbalancedEntries === 0;
    return { action: ok ? "reconciliation.ok" : "reconciliation.investigate", capability: "propose.reconciliation", confidence: 0.99, estimatedCostCents: 0, payload: i, evidence: [`trial balance ${i.trialBalanceCents}`, `unbalanced ${i.unbalancedEntries}`] };
  },
  ATLAS: (_d, ctx) => {
    const i = ctx.input as { readyOrders: number };
    return { action: "route_plan.propose", capability: "propose.route_plan", confidence: i.readyOrders > 0 ? 0.8 : 0.2, estimatedCostCents: 0, payload: i, evidence: [`${i.readyOrders} ready orders`] };
  },
  SAGE: (_d, ctx) => ({ action: "briefing.summarize", capability: "read.metrics", confidence: 0.9, estimatedCostCents: 0, payload: ctx.input, evidence: ["computed from application records"] }),
  NEXUS: (_d, ctx) => {
    const i = ctx.input as { prospects: { id: string; stage: string; daysSinceTouch: number }[] };
    const due = (i.prospects ?? []).filter((p) => p.daysSinceTouch >= 5 && !["won", "lost"].includes(p.stage));
    return { action: "followup.propose", capability: "propose.merchant_followup", confidence: 0.75, estimatedCostCents: 0, payload: { prospects: due.map((p) => p.id) }, evidence: [`${due.length} prospects untouched >= 5 days`] };
  },
};

export function recoveryBrain(kind: ExceptionKind, retryCount: number, maxRetries: number): AgentBrain {
  return () => ({ action: "recovery.recommend", capability: "propose.recovery", confidence: 0.8, estimatedCostCents: 0,
    payload: recommendRecovery(kind, { retryCount, maxRetries }), evidence: [`kind ${kind}`, `retries ${retryCount}/${maxRetries}`] });
}
