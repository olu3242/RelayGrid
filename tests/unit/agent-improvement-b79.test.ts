import { describe, expect, it } from "vitest";
import { EVALUATION_RULES, evaluateAgent, type AgentPerformance } from "@/domains/agents/improvement";

const row = (o: Partial<AgentPerformance>): AgentPerformance => ({ agent_code: "CLARA", instruction_version: "v1", mode: "deterministic_fallback", runs: 0, recommendations: 0,
  reviewed: 0, accepted: 0, rejected: 0, avg_confidence_accepted: null, avg_confidence_rejected: null, outcomes: 0, succeeded: 0, outcome_failed: 0, ...o });
const BASE = "You are CLARA. Propose only; never execute. Cite evidence.";

describe("B79 deterministic agent evaluator", () => {
  it("makes no finding from fewer than the minimum human reviews", () => {
    expect(evaluateAgent("CLARA", "v1", BASE, [row({ runs: 9, reviewed: 9, rejected: 9 })], [])).toEqual([]);
  });

  it("low acceptance proposes a revised instruction draft that keeps the original and cites reviewer notes", () => {
    const f = evaluateAgent("CLARA", "v1", BASE, [row({ runs: 12, recommendations: 12, reviewed: 10, accepted: 2, rejected: 8, avg_confidence_accepted: "0.7", avg_confidence_rejected: "0.6" })],
      ["tone too formal", "tone too formal", "missing order reference"]);
    expect(f).toHaveLength(1);
    expect(f[0]!.kind).toBe("instructions");
    expect(f[0]!.instructions!.startsWith(BASE)).toBe(true);
    expect(f[0]!.instructions).toContain('"tone too formal"; "missing order reference"');
    expect(f[0]!.rationale).toContain("20% of 10");
    expect(f[0]!.evaluation).toMatchObject({ evaluator: "agent-eval-v1", acceptance: 0.2, version: "v1" });
  });

  it("a high outcome failure rate proposes a revision even when reviewers accept", () => {
    const f = evaluateAgent("CLARA", "v1", BASE, [row({ reviewed: 10, accepted: 10, outcomes: 6, succeeded: 3, outcome_failed: 3, avg_confidence_accepted: 0.8 })], []);
    expect(f.map((x) => x.kind)).toEqual(["instructions"]);
    expect(f[0]!.rationale).toContain("50% of 6 executed");
  });

  it("confidence that does not separate accepted from rejected is a governance review, never an instruction change", () => {
    const f = evaluateAgent("CLARA", "v1", BASE, [row({ reviewed: 10, accepted: 7, rejected: 3, avg_confidence_accepted: 0.7, avg_confidence_rejected: 0.8 })], []);
    expect(f).toEqual([expect.objectContaining({ kind: "governance_review" })]);
    expect(f[0]!.instructions).toBeUndefined();
  });

  it("only the active version counts, and modes are reported separately", () => {
    const rows = [row({ instruction_version: "v0", reviewed: 50, rejected: 50 }), row({ reviewed: 6, accepted: 6, mode: "deterministic_fallback", runs: 6 }),
      row({ reviewed: 6, accepted: 6, mode: "live_model", runs: 6 })];
    expect(evaluateAgent("CLARA", "v1", BASE, rows, [])).toEqual([]);
    const f = evaluateAgent("CLARA", "v1", BASE, [...rows, row({ reviewed: 10, rejected: 10, runs: 10 })], []);
    expect(f[0]!.evaluation).toMatchObject({ modes: { deterministic_fallback: 16, live_model: 6 }, reviewed: 22 });
    expect(EVALUATION_RULES.minReviewed).toBe(10);
  });
});
