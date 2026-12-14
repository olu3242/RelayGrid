import { describe, expect, it } from "vitest";
import {
  ASSUMPTION_REGISTRY, calculators, compareModels, densityBenchmark, EXPENSE_CATEGORIES, fixedOverheadCents, founderEconomics, HISTORICAL_SYNTHETIC_SEED,
  merchantShares, METRIC_LABELS, PLANNING_CONSERVATIVE, reconcileReported, sensitivity, SENSITIVITY_AXES, stressTest, STRESS_SCENARIOS, toCsv, validateAssumptions,
} from "@/domains/economics/founder";
import { DEFAULT_SCENARIO, DENSITY_POLICY_V1, simulate } from "@/domains/simulation/sim";

describe("B32 assumptions registry (L11)", () => {
  it("one registry: $1,200 conservative planning (active) and $560 historical synthetic seed (reference)", () => {
    expect(fixedOverheadCents(PLANNING_CONSERVATIVE)).toBe(120000);
    expect(fixedOverheadCents(HISTORICAL_SYNTHETIC_SEED)).toBe(56000);
    expect(ASSUMPTION_REGISTRY.filter((a) => a.status === "active").map((a) => a.version)).toEqual([PLANNING_CONSERVATIVE.version]);
    expect(HISTORICAL_SYNTHETIC_SEED.kind).toBe("historical");
  });
  it("covers every required expense category in the planning set", () => {
    const cats = new Set(PLANNING_CONSERVATIVE.lines.map((l) => l.category));
    for (const c of EXPENSE_CATEGORIES) expect(cats.has(c), c).toBe(true);
    expect(validateAssumptions(PLANNING_CONSERVATIVE)).toEqual([]);
  });
  it("rejects double counting", () => {
    const dup = { ...PLANNING_CONSERVATIVE, lines: [...PLANNING_CONSERVATIVE.lines, { ...PLANNING_CONSERVATIVE.lines[0]! }] };
    expect(validateAssumptions(dup).some((i) => i.severity === "error" && /duplicate/.test(i.message))).toBe(true);
    const proc = { ...PLANNING_CONSERVATIVE, lines: [...PLANNING_CONSERVATIVE.lines, { category: "payment_processing" as const, scope: "monthly fee", basis: "fixed" as const, amountCents: 2500, note: "" }] };
    expect(validateAssumptions(proc).some((i) => /double-counts/.test(i.message))).toBe(true);
    const fuel = { ...PLANNING_CONSERVATIVE, lines: [...PLANNING_CONSERVATIVE.lines, { category: "fuel" as const, scope: "fleet fuel", basis: "fixed" as const, amountCents: 30000, note: "" }] };
    expect(validateAssumptions(fuel).some((i) => /courier pay floors/.test(i.message))).toBe(true);
    const disp = { ...PLANNING_CONSERVATIVE, lines: [...PLANNING_CONSERVATIVE.lines, { category: "disputes" as const, scope: "chargebacks", basis: "fixed" as const, amountCents: 5000, note: "" }] };
    expect(validateAssumptions(disp).some((i) => /disputes/.test(i.message))).toBe(true);
  });
});

describe("B32 reconciliation of reported results", () => {
  const r = reconcileReported();
  it("reproduces 10/15/45/70 per day within $1 from the same engine and seed", () => {
    expect(r.rows.map((x) => x.withinOneDollar)).toEqual([true, true, true, true]);
    expect(r.rows.map((x) => Math.round(x.reproducedCents / 100))).toEqual([-152, 405, 3820, 6742]);
  });
  it("the 50/day → $6,500 claim does not hold as operating profit; it was legacy founder total income", () => {
    expect(r.claim50.holds).toBe(false);
    expect(r.claim50.operatingProfitCents).toBeLessThan(650000);
    expect(r.claim50.legacyFounderTotalIncomeCents).toBeGreaterThanOrEqual(650000);
    expect(r.claim50.legacyFounderTotalIncomeCents).toBe(r.claim50.operatingProfitCents + r.claim50.founderDrivingCents);
    expect(r.claim50.founderEconomicIncomeCents).toBeLessThan(r.claim50.legacyFounderTotalIncomeCents);
  });
});

describe("B32 18 metrics and operating models", () => {
  it("computes all 18 metrics with consistent identities", () => {
    const { metrics: m } = founderEconomics(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, "B");
    expect(Object.keys(METRIC_LABELS)).toHaveLength(18);
    for (const k of Object.keys(METRIC_LABELS)) expect(m).toHaveProperty(k);
    expect(m.routeContributionCents).toBe(m.grossDeliveryRevenueCents - m.thirdPartyCourierCompCents - m.founderDrivingCompCents - m.otherDirectExpensesCents);
    expect(m.operatingProfitCents).toBe(m.routeContributionCents - m.fixedOverheadCents);
    expect(m.founderEconomicIncomeCents).toBe(m.founderDrivingCompCents - m.founderVehicleExpensesCents + m.distributableCashCents);
    expect(m.customerTipsCents).toBe(0); // no tip data: never invented
    expect(m.distributableCashCents).toBeLessThanOrEqual(Math.max(0, m.operatingProfitCents));
  });
  it("founder vehicle expenses reduce founder income, never operating profit (no double count)", () => {
    const base = founderEconomics(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, "B");
    const pricier = { ...PLANNING_CONSERVATIVE, lines: PLANNING_CONSERVATIVE.lines.map((l) => (l.basis === "founder_per_mile" ? { ...l, amountCents: l.amountCents * 2 } : l)) };
    const x = founderEconomics(DEFAULT_SCENARIO, pricier, "B");
    expect(x.metrics.operatingProfitCents).toBe(base.metrics.operatingProfitCents);
    expect(x.metrics.founderEconomicIncomeCents).toBeLessThan(base.metrics.founderEconomicIncomeCents);
  });
  it("A founder-only, B mixed, C non-driving behave as defined", () => {
    const [a, b, c] = compareModels(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE);
    expect(a!.metrics.thirdPartyCourierCompCents).toBe(0);
    expect(c!.metrics.founderDrivingCompCents).toBe(0);
    expect(c!.metrics.founderVehicleExpensesCents).toBe(0);
    expect(b!.metrics.founderDrivingCompCents).toBeGreaterThan(0);
    expect(a!.unfulfilledShare).toBeGreaterThan(b!.unfulfilledShare); // one driver cannot serve 45/day
  });
});

describe("B32 sensitivity, stress and calculators", () => {
  it("full sensitivity matrix: 12 volumes x 8 merchant counts x 4 day counts x 5 density levels", () => {
    const cells = sensitivity(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, "B", { merchants: SENSITIVITY_AXES.merchants, operatingDays: SENSITIVITY_AXES.operatingDays, density: SENSITIVITY_AXES.density });
    expect(cells).toHaveLength(12 * 8 * 4 * 5);
    const at = (dd: number) => cells.find((c) => c.dailyDeliveries === dd && c.merchants === 9 && c.operatingDays === 22 && c.density === 4)!;
    expect(at(100).operatingProfitCents).toBeGreaterThan(at(10).operatingProfitCents);
    expect(merchantShares(1)[0]).toBe(1);
  });
  it("ten stress scenarios against the baseline; reduced pricing hurts profit", () => {
    const s = stressTest(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, "B");
    expect(s).toHaveLength(STRESS_SCENARIOS.length + 1);
    expect(STRESS_SCENARIOS).toHaveLength(10);
    expect(s.find((x) => x.code === "reduced_pricing")!.deltaOperatingProfitCents).toBeLessThan(0);
    expect(s.find((x) => x.code === "empty_miles")!.deltaOperatingProfitCents).toBeLessThan(0);
    expect(s.find((x) => x.code === "payment_delays")!.workingCapitalCents).toBeGreaterThan(s[0]!.workingCapitalCents);
  });
  it("calculators: break-even, income targets ($3k-$10k incl. $6.5k), runway, concentration, capacity", () => {
    const c = calculators(DEFAULT_SCENARIO, PLANNING_CONSERVATIVE, "B");
    expect(c.breakEven.dailyDeliveries).toBe(12);
    expect(c.founderIncome.targets.map((t) => t.targetCents)).toEqual([300000, 500000, 650000, 800000, 1000000]);
    const t65 = c.founderIncome.targets.find((t) => t.targetCents === 650000)!.dailyDeliveries!;
    expect(t65).toBeGreaterThan(50); // B32 definition: $6,500 needs more than 50/day
    expect(c.merchantConcentration.risk).toBe("high");
    expect(c.requiredCapacity.couriersAt6hShifts).toBeGreaterThan(0);
    expect(c.contributionForecast).toHaveLength(6);
  });
  it("CSV export escapes values", () => {
    expect(toCsv([{ a: 1, b: "x,y", c: 'q"' }])).toBe('a,b,c\n1,"x,y","q"""\n');
  });
});

describe("B24 density benchmark (identical seed)", () => {
  it("default day: density policy raises contribution and cuts deadhead; floors never breached", () => {
    const b = densityBenchmark(DEFAULT_SCENARIO, DENSITY_POLICY_V1);
    expect(b.after.routeContributionCents).toBeGreaterThan(b.before.routeContributionCents);
    expect(b.after.deadheadRatio).toBeLessThanOrEqual(0.2);
    expect(b.before.deadheadRatio).toBeGreaterThan(0.2);
    expect(b.after.minPayOverFloorCents).toBeGreaterThanOrEqual(0);
    expect(b.before.minPayOverFloorCents).toBeGreaterThanOrEqual(0);
  });
  it("under-priced on-demand day: gate approves, reprices, defers and rejects instead of running losing routes", () => {
    const b = densityBenchmark({ ...DEFAULT_SCENARIO, scheduledShare: 0.3, priceOverrideCents: 1199 }, DENSITY_POLICY_V1);
    const d = b.after.decisions;
    expect(d.approvedRoutes).toBeGreaterThan(0); expect(d.repricedRoutes).toBeGreaterThan(0);
    expect(d.deferredOrders).toBeGreaterThan(0); expect(d.rejectedOrders).toBeGreaterThan(0);
    expect(b.before.operatingProfitCents).toBeLessThan(0);
    expect(b.after.operatingProfitCents).toBeGreaterThan(b.before.operatingProfitCents);
    expect(b.after.negativeRoutesAfterFailures).toBeLessThan(b.before.negativeRoutesAfterFailures);
  });
  it("baseline engine unchanged when no density policy is set", () => {
    expect(simulate(DEFAULT_SCENARIO).monthly.operatingProfitCents).toBe(381993);
  });
});

describe("San Antonio pilot pack (G44-G47)", async () => {
  const { runPilotPack } = await import("@/domains/simulation/pilot-pack");
  const pack = runPilotPack();
  it("runs scenarios A/B/C on normal and adverse days", () => {
    expect(pack.map((r) => `${r.scenario}:${r.day}`)).toEqual(["A:normal", "A:adverse", "B:normal", "B:adverse", "C:normal", "C:adverse"]);
  });
  it("adverse days cost money and service; courier floors never breached", () => {
    for (const m of ["A", "B", "C"]) {
      const n = pack.find((r) => r.scenario === m && r.day === "normal")!, a = pack.find((r) => r.scenario === m && r.day === "adverse")!;
      expect(a.monthlyOperatingProfitCents).toBeLessThan(n.monthlyOperatingProfitCents);
      expect(a.successRate).toBeLessThanOrEqual(n.successRate);
    }
    for (const r of pack) expect(r.minPayOverFloorCents).toBeGreaterThanOrEqual(0);
  });
});
