/**
 * B30 event -> agent matrix (mirrors public.agent_event_routes). Each route names the agent that proposes, the input
 * the deterministic brain needs, and the outcome measure reviewed in the founder command center.
 */
export const AGENT_EVENTS = ["ORDER_CREATED", "CAPACITY_SHORTAGE", "DISPATCH_TIMEOUT", "POLICY_EXCEPTION", "CUSTOMER_ISSUE",
  "RECONCILIATION_DIFFERENCE", "DAILY_OPERATIONS_CLOSED", "MERCHANT_INTEREST_RECEIVED"] as const;
export type AgentEvent = (typeof AGENT_EVENTS)[number];

export const EVENT_MATRIX: Record<AgentEvent, { agent: string; outcome: string }> = {
  ORDER_CREATED: { agent: "ATLAS", outcome: "share of ready orders planned within the planning cycle" },
  CAPACITY_SHORTAGE: { agent: "PULSE", outcome: "forecast gap closed before the window opens" },
  DISPATCH_TIMEOUT: { agent: "RELAY", outcome: "offers accepted after re-ranking / minutes to acceptance" },
  POLICY_EXCEPTION: { agent: "GUARDIAN", outcome: "policy violations caught before execution" },
  CUSTOMER_ISSUE: { agent: "CLARA", outcome: "drafts accepted by a human without edits" },
  RECONCILIATION_DIFFERENCE: { agent: "FINN", outcome: "differences explained before the batch closes" },
  DAILY_OPERATIONS_CLOSED: { agent: "SAGE", outcome: "briefings reviewed by the founder" },
  MERCHANT_INTEREST_RECEIVED: { agent: "NEXUS", outcome: "follow-up drafts approved within 48 h" },
};

/** Outcome measure from reviewed runs: accepted / reviewed (null until a human has reviewed something). */
export function outcomeRate(reviews: { decision: "accepted" | "rejected" }[]): number | null {
  return reviews.length ? reviews.filter((r) => r.decision === "accepted").length / reviews.length : null;
}
