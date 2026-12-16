import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { calculationBridge, HISTORICAL_SYNTHETIC_SEED, INCOME_TARGETS_CENTS, PLANNING_CONSERVATIVE, scenarioGrid, SCENARIO_VOLUMES,
  targetRequirements, reconcileReported } from "../../src/domains/economics/founder";
import { DEFAULT_SCENARIO } from "../../src/domains/simulation/sim";

/** B63: one engine, one set of inputs, every figure SIMULATED. Evidence: docs/execution/evidence/founder-scenarios.json */
const evidence: Record<string, unknown> = { scope: "SIMULATED (deterministic seed 42); assumptions are estimates, not invoices or results" };

describe("B63 founder scenario grid", () => {
  for (const a of [PLANNING_CONSERVATIVE, HISTORICAL_SYNTHETIC_SEED]) {
    it(`${a.version}: every mandated volume × model, with unserved demand reported`, () => {
      const grid = scenarioGrid(DEFAULT_SCENARIO, a);
      expect(grid).toHaveLength(SCENARIO_VOLUMES.length * 3);
      for (const r of grid) {
        expect(Object.keys(r.meetsTarget).map(Number)).toEqual([...INCOME_TARGETS_CENTS]);
        expect(r.unfulfilledShare).toBeGreaterThanOrEqual(0);
        if (r.breakEvenPriceCents !== null && r.operatingProfitCents < 0) expect(r.breakEvenPriceCents).toBeGreaterThan(r.avgPriceCents);
      }
      // with courier capacity (B, C) more volume never lowers revenue
      for (const m of ["B", "C"]) {
        const rev = grid.filter((r) => r.model === m).map((r) => r.revenueCents);
        expect(rev.every((v, i) => i === 0 || v >= rev[i - 1]!)).toBe(true);
      }
      // founder-only (A) is capacity-bound: revenue plateaus and the unserved share is reported, not hidden
      const fo = grid.filter((r) => r.model === "A");
      expect(fo.at(-1)!.revenueCents).toBeLessThan(fo.find((r) => r.daily === 40)!.revenueCents * 1.1);
      expect(fo.at(-1)!.unfulfilledShare).toBeGreaterThan(0.5);
      expect(fo.map((r) => r.unfulfilledShare).every((v, i, x) => i === 0 || v >= x[i - 1]! - 0.001)).toBe(true);
      evidence[a.version] = { grid };
    });
  }

  it("income targets: minimum volume, merchants, hours and working capital per model", () => {
    const req = targetRequirements(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE);
    const a = req.find((r) => r.model === "A")!, b = req.find((r) => r.model === "B")!, c = req.find((r) => r.model === "C")!;
    // founder-only is capacity-bound: the $6,500 target is unreachable (honest finding, not a defect)
    expect(a.targets.find((t) => t.targetCents === 650000)!.reachable).toBe(false);
    const b65 = b.targets.find((t) => t.targetCents === 650000)!, c65 = c.targets.find((t) => t.targetCents === 650000)!;
    expect(b65.reachable && c65.reachable).toBe(true);
    // a non-driving founder needs more volume than a driving one for the same income
    expect(c65.daily!).toBeGreaterThan(b65.daily!);
    // targets are monotonic
    for (const r of [b, c]) { const d = r.targets.map((t) => t.daily ?? Infinity); expect(d.every((v, i) => i === 0 || v >= d[i - 1]!)).toBe(true); }
    evidence.targetRequirements = req;
  });

  it("calculation bridge from the legacy 50/day estimate to founder economic income has zero residual", () => {
    const bridges = [10, 15, 45, 50, 70].map((d) => calculationBridge(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, d));
    for (const b of bridges) expect(b.residualCents).toBe(0);
    const b50 = bridges.find((b) => b.daily === 50)!;
    expect(b50.steps[0]!.cents).toBeGreaterThanOrEqual(650000);         // the legacy figure did clear $6,500 …
    expect(b50.founderEconomicIncomeCents).toBeLessThan(650000);        // … founder economic income does not
    evidence.bridges = bridges;
    evidence.historicalReconciliation = reconcileReported();
  });
});

afterAll(() => {
  const out = path.join(process.cwd(), "docs/execution/evidence");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "founder-scenarios.json"), JSON.stringify(evidence, null, 2));
});
