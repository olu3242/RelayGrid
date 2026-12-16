import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fixedOverheadCents, HISTORICAL_SYNTHETIC_SEED, INCOME_TARGETS_CENTS, PLANNING_CONSERVATIVE } from "@/domains/economics/founder";
import {
  DAILY_VOLUMES, DRIVING_HOURS_PER_WEEK, drivingScenarios, evaluate, expensesByEvidence, leversFor, merchantDayGrid, merchantsFor, minimumSustainable,
  OPERATING_DAYS, reconcileWithB63, sensitivityMatrix, SUSTAINABILITY_LIMITS, workloadHours, WORKLOAD_PLANNING_V1,
} from "@/domains/economics/sustainability";

/** B76: founder sustainability on the one B32 engine. Every figure SIMULATED. Evidence: docs/execution/evidence/founder-sustainability.json */
const matrix = sensitivityMatrix();
const scenarios = drivingScenarios();
const levers = leversFor(650000, 20);

describe("B76 founder financial sustainability", () => {
  it("keeps actual, quoted, estimated and synthetic expenses separate; nothing is actual or quoted", () => {
    const plan = expensesByEvidence(PLANNING_CONSERVATIVE), seed = expensesByEvidence(HISTORICAL_SYNTHETIC_SEED);
    expect(plan.actual.lines + plan.quoted.lines + seed.actual.lines + seed.quoted.lines).toBe(0);
    expect(plan.estimated.fixedMonthlyCents).toBe(fixedOverheadCents(PLANNING_CONSERVATIVE));
    expect(seed.synthetic.fixedMonthlyCents).toBe(fixedOverheadCents(HISTORICAL_SYNTHETIC_SEED));
    expect(plan.synthetic.lines).toBe(0);
  });

  it("evaluates 0/10/20/30/40/46 h/week driving; founder pay is counted once and the courier split adds up", () => {
    expect(scenarios.map((x) => x.drivingHoursPerWeek)).toEqual([...DRIVING_HOURS_PER_WEEK]);
    for (const x of scenarios) {
      expect(x.doubleCount).toEqual({ courierCompSplitOk: true, founderCompCountedOnce: true });
      expect(x.founderDrivingHoursPerWeek).toBeLessThanOrEqual(x.drivingHoursPerWeek + 0.05);
      expect(x.founderTotalHoursPerWeek).toBeCloseTo(x.founderDrivingHoursPerWeek + x.founderWorkloadHoursPerWeek, 0);
    }
    expect(scenarios[0]!.founderDrivingCompCents).toBe(0);
    for (let i = 1; i < scenarios.length; i++) expect(scenarios[i]!.founderDrivingHoursPerWeek).toBeGreaterThanOrEqual(scenarios[i - 1]!.founderDrivingHoursPerWeek);
    // driving above the 20 h/week target is never sustainable, however much it earns
    for (const x of scenarios.filter((s) => s.founderDrivingHoursPerWeek > SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek)) expect(x.sustainable).toBe(false);
  });

  it("founder workload covers administration, acquisition, support, reconciliation and intervention, and grows with volume and merchants", () => {
    const small = workloadHours(WORKLOAD_PLANNING_V1, 220, 2, 22), big = workloadHours(WORKLOAD_PLANNING_V1, 2200, 15, 26);
    for (const k of ["administration", "merchantAcquisition", "support", "reconciliation", "operationalIntervention"] as const) expect(small[k]).toBeGreaterThan(0);
    expect(big.support).toBeGreaterThan(small.support);
    expect(big.merchantAcquisition).toBeGreaterThan(small.merchantAcquisition);
    expect(big.operationalIntervention).toBeGreaterThan(small.operationalIntervention);
  });

  it("the sensitivity matrix gives, per income objective and driving budget, a minimal sustainable configuration or the reasons there is none", () => {
    expect(matrix).toHaveLength(INCOME_TARGETS_CENTS.length * DRIVING_HOURS_PER_WEEK.length);
    for (const m of matrix) {
      if (m.reachable) {
        const c = m.config!;
        expect(c.sustainable).toBe(true);
        expect(c.founderEconomicIncomeCents).toBeGreaterThanOrEqual(m.targetCents);
        expect(c.merchants).toBeLessThanOrEqual(20);
        expect(DAILY_VOLUMES).toContain(c.dailyDeliveries);
        // minimal: no smaller tested volume meets the objective sustainably on any operating-day setting
        for (const daily of DAILY_VOLUMES.filter((d) => d < c.dailyDeliveries)) for (const days of OPERATING_DAYS) {
          const x = evaluate({ dailyDeliveries: daily, merchants: Math.min(20, merchantsFor(daily)), operatingDays: days, drivingHoursPerWeek: m.drivingHoursPerWeek });
          expect(x.sustainable && x.founderEconomicIncomeCents >= m.targetCents).toBe(false);
        }
      } else {
        expect(m.config).toBeNull();
        expect(m.blockingReasons).toHaveLength(OPERATING_DAYS.length);
      }
      if (m.ignoringFounderHours) expect(m.ignoringFounderHours.founderEconomicIncomeCents).toBeGreaterThanOrEqual(m.targetCents);
    }
    // every driving budget above 20 h/week is unsustainable by definition: no configuration is reported as reachable
    for (const m of matrix.filter((x) => x.drivingHoursPerWeek > SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek)) expect(m.reachable).toBe(false);
  });

  it("$6,500 at ≤ 20 h/week driving: reachable only with six operating days a week; not at 22 days within 100/day", () => {
    const m = minimumSustainable(650000, 20);
    expect(m.reachable).toBe(true);
    expect(m.config!.operatingDays).toBeGreaterThanOrEqual(26);
    for (const daily of DAILY_VOLUMES) {
      const x = evaluate({ dailyDeliveries: daily, merchants: Math.min(20, merchantsFor(daily)), operatingDays: 22, drivingHoursPerWeek: 20 });
      expect(x.sustainable && x.founderEconomicIncomeCents >= 650000).toBe(false);
    }
  });

  it("from the 45/day pilot reference, quantifies each lever for $6,500 at 20 h/week, and says why a lever cannot reach it", () => {
    expect(levers.reference.founderEconomicIncomeCents).toBeLessThan(650000);
    expect(levers.levers.map((l) => l.lever)).toEqual(["price", "volume", "productivity", "fixed_cost"]);
    for (const l of levers.levers) {
      if (l.value === null) { expect(l.result).toBeNull(); expect(l.blockedBy!.length).toBeGreaterThan(0); }
      else { expect(l.result!.sustainable).toBe(true); expect(l.result!.founderEconomicIncomeCents).toBeGreaterThanOrEqual(650000); }
    }
  });

  it("reconciles with the B63 table and lists every changed input", () => {
    const r = reconcileWithB63();
    expect(r.rows.map((x) => x.targetCents)).toEqual([...INCOME_TARGETS_CENTS]);
    expect(r.changedInputs.map((x) => x.input)).toEqual(["founder driving", "founder non-driving hours", "route density", "merchants", "sustainability"]);

    const out = path.join(process.cwd(), "docs/execution/evidence");
    mkdirSync(out, { recursive: true });
    const slim = (x: ReturnType<typeof evaluate> | null) => x && {
      daily: x.dailyDeliveries, merchants: x.merchants, operatingDays: x.operatingDays, drivingBudgetHoursPerWeek: x.drivingHoursPerWeek,
      revenueCents: x.revenueCents, collectedCashCents: x.collectedCashCents, thirdPartyCourierCents: x.thirdPartyCourierCents,
      founderDrivingCompCents: x.founderDrivingCompCents, founderVehicleCents: x.founderVehicleCents, routeContributionCents: x.routeContributionCents,
      fixedOverheadCents: x.fixedOverheadCents, operatingProfitCents: x.operatingProfitCents, receivablesCents: x.receivablesCents, payablesCents: x.payablesCents,
      workingCapitalCents: x.workingCapitalCents, reservesCents: x.reservesCents, distributableCents: x.distributableCents,
      founderEconomicIncomeCents: x.founderEconomicIncomeCents, founderDrivingHoursPerWeek: x.founderDrivingHoursPerWeek,
      founderWorkloadHoursPerWeek: x.founderWorkloadHoursPerWeek, founderTotalHoursPerWeek: x.founderTotalHoursPerWeek,
      effectiveFounderHourlyCents: x.effectiveFounderHourlyCents, workload: x.workloadBreakdownMonthly, unfulfilledShare: x.unfulfilledShare,
      courierNetHourlyCents: x.courierNetHourlyCents, deliveriesPerHour: x.deliveriesPerHour, sustainable: x.sustainable, violations: x.violations,
    };
    writeFileSync(path.join(out, "founder-sustainability.json"), JSON.stringify({
      scope: "SIMULATED (seed 42, fa-planning-conservative-v1, fw-planning-v1); assumptions are labelled estimates, not invoices, quotes or results",
      limits: SUSTAINABILITY_LIMITS,
      expenses_by_evidence: { planning: expensesByEvidence(PLANNING_CONSERVATIVE), historical: expensesByEvidence(HISTORICAL_SYNTHETIC_SEED) },
      driving_scenarios_at_45_per_day_22_days: scenarios.map(slim),
      sensitivity_matrix: matrix.map((m) => ({ targetCents: m.targetCents, drivingBudgetHoursPerWeek: m.drivingHoursPerWeek, reachable: m.reachable,
        minimum: slim(m.config), bestSustainable: m.reachable ? null : slim(m.bestSustainable), blockingReasons: m.blockingReasons,
        ignoringFounderHours: slim(m.ignoringFounderHours) })),
      merchant_day_grid_at_20h: merchantDayGrid(20),
      levers_6500_at_20h_from_45_per_day: { reference: slim(levers.reference), levers: levers.levers.map((l) => ({ lever: l.lever, required: l.required, value: l.value, blockedBy: l.blockedBy ?? [] })) },
      reconciliation_with_b63: r,
    }, null, 2) + "\n");
  });
});
