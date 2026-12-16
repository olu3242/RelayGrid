/**
 * B79 governed improvement — the deterministic evaluator (Observe -> Evaluate -> Recommend).
 * It reads recorded performance for an agent's ACTIVE instruction version and either recommends a new instruction
 * version (a draft a human reviews, approves and activates) or a governance review (a note for the policy owner; never
 * activated). It cannot touch permissions, thresholds, pricing, pay, payouts or governance. No model is involved.
 */
export const EVALUATOR_VERSION = "agent-eval-v1";

export const EVALUATION_RULES = {
  minReviewed: 10,        // no finding from fewer human reviews
  minAcceptance: 0.6,     // below this acceptance rate, revise the instructions
  minOutcomes: 5,
  maxOutcomeFailure: 0.3, // at or above this failure rate among executed outcomes, revise the instructions
} as const;

export interface AgentPerformance {
  agent_code: string; instruction_version: string; mode: string;
  runs: number; recommendations: number; reviewed: number; accepted: number; rejected: number;
  avg_confidence_accepted: number | string | null; avg_confidence_rejected: number | string | null;
  outcomes: number; succeeded: number; outcome_failed: number;
}

export interface Finding {
  agent: string; kind: "instructions" | "governance_review"; rationale: string;
  evaluation: Record<string, unknown>; instructions?: string;
}

const num = (v: number | string | null) => (v == null ? null : Number(v));
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Combine rows for one agent's active version across modes (deterministic and live are reported, not mixed silently). */
export function summarize(rows: AgentPerformance[]) {
  const s = { runs: 0, recommendations: 0, reviewed: 0, accepted: 0, rejected: 0, outcomes: 0, succeeded: 0, outcome_failed: 0, modes: {} as Record<string, number> };
  let accW = 0, accN = 0, rejW = 0, rejN = 0;
  for (const r of rows) {
    s.runs += r.runs; s.recommendations += r.recommendations; s.reviewed += r.reviewed; s.accepted += r.accepted; s.rejected += r.rejected;
    s.outcomes += r.outcomes; s.succeeded += r.succeeded; s.outcome_failed += r.outcome_failed;
    s.modes[r.mode] = (s.modes[r.mode] ?? 0) + r.runs;
    const ca = num(r.avg_confidence_accepted), cr = num(r.avg_confidence_rejected);
    if (ca != null) { accW += ca * r.accepted; accN += r.accepted; }
    if (cr != null) { rejW += cr * r.rejected; rejN += r.rejected; }
  }
  return { ...s, avg_confidence_accepted: accN ? accW / accN : null, avg_confidence_rejected: rejN ? rejW / rejN : null };
}

/**
 * Evaluate one agent. `notes` are human rejection notes and outcome feedback for the active version (most recent first).
 * Returns at most one instructions finding and one governance finding.
 */
export function evaluateAgent(agent: string, activeVersion: string, activeInstructions: string, rows: AgentPerformance[], notes: string[]): Finding[] {
  const s = summarize(rows.filter((r) => r.agent_code === agent && r.instruction_version === activeVersion));
  const R = EVALUATION_RULES;
  const evaluation = { evaluator: EVALUATOR_VERSION, rules: R, version: activeVersion, ...s };
  const out: Finding[] = [];
  if (s.reviewed < R.minReviewed) return out;
  const acceptance = s.accepted / s.reviewed;
  const failure = s.outcomes >= R.minOutcomes ? s.outcome_failed / s.outcomes : null;
  const reasons: string[] = [];
  if (acceptance < R.minAcceptance) reasons.push(`reviewers accepted ${pct(acceptance)} of ${s.reviewed} recommendations (threshold ${pct(R.minAcceptance)})`);
  if (failure != null && failure >= R.maxOutcomeFailure) reasons.push(`${pct(failure)} of ${s.outcomes} executed recommendations failed (threshold ${pct(R.maxOutcomeFailure)})`);
  if (reasons.length) {
    const top = [...new Set(notes.map((n) => n.trim()).filter(Boolean))].slice(0, 5);
    const guidance = [`Reviewer guidance (${EVALUATOR_VERSION}, from ${s.reviewed} reviews of ${activeVersion}): ${reasons.join("; ")}.`,
      top.length ? `Most recent reviewer notes: ${top.map((n) => `"${n.slice(0, 160)}"`).join("; ")}.` : "No reviewer notes were recorded.",
      "Address these before proposing; when evidence is thin, lower confidence so a human reviews it."].join(" ");
    out.push({ agent, kind: "instructions", rationale: `Revise ${agent} instructions: ${reasons.join("; ")}.`, evaluation: { ...evaluation, acceptance, failure },
      instructions: `${activeInstructions.trim()}\n\n${guidance}`.slice(0, 8000) });
  }
  const ca = s.avg_confidence_accepted, cr = s.avg_confidence_rejected;
  if (ca != null && cr != null && s.accepted > 0 && s.rejected > 0 && cr >= ca) {
    out.push({ agent, kind: "governance_review",
      rationale: `${agent} confidence does not separate accepted (${ca.toFixed(2)}) from rejected (${cr.toFixed(2)}) recommendations. The confidence threshold is a governance setting: review it with the policy owner.`,
      evaluation: { ...evaluation, acceptance } });
  }
  return out;
}
