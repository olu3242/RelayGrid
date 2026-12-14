import { describe, expect, it } from "vitest";
import { DEFAULT_SCENARIO, assessTargets, breakEven, rng, simulate, sweep } from "@/domains/simulation/sim";
import { runAgent, type AgentDefinition, type AgentRunRecord, type RuntimeDeps } from "@/domains/agents/runtime";
import { AGENTS, SIMULATED_BRAINS, agentByCode, recoveryBrain } from "@/domains/agents/registry";
import { coverageGaps, expansionRecommendation, forecastDemand } from "@/domains/network/intelligence";
import { recommendRecovery } from "@/domains/recovery/recommend";
import { PILOT_COMPENSATION_V1, PILOT_PRICING_V1 } from "@/domains/pricing/policy";
import { parseCsv, validateOrderCsv } from "@/domains/orders/csv";

describe("simulation (B13)", () => {
  it("rng is deterministic", () => {
    const a = rng(7), b = rng(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
  const r = simulate(DEFAULT_SCENARIO);
  it("is reproducible for the same seed", () => expect(simulate(DEFAULT_SCENARIO).monthly).toEqual(r.monthly));
  it("accounting identities hold in integer cents", () => {
    const m = r.monthly;
    for (const v of Object.values(m)) expect(Number.isInteger(v)).toBe(true);
    expect(m.routeContributionCents).toBe(m.revenueCents - m.courierCompCents - m.variableCostsCents);
    expect(m.operatingProfitCents).toBe(m.routeContributionCents - m.fixedOverheadCents);
    // founder driving is inside courier comp (expense) and counted once in founder income
    expect(m.founderDrivingCents).toBeLessThanOrEqual(m.courierCompCents);
    expect(m.founderTotalIncomeCents).toBe(m.founderDrivingCents + m.ownerDistributionCapacityCents);
  });
  it("labels outputs as simulated / assumption", () => {
    expect(r.labels.monthly).toBe("simulated");
    expect(r.assumptions.pricing_version).toBe("pilot-pricing-v2");
  });
  it("courier net hourly respects the floor at route level", () => expect(r.courier.netHourlyCents).toBeGreaterThanOrEqual(2000));
  it("higher fuel cost lowers courier net first; platform profit never rises", () => {
    const hi = simulate({ ...DEFAULT_SCENARIO, fuelCostMultiplier: 1.6 });
    expect(hi.courier.netHourlyCents).toBeLessThan(r.courier.netHourlyCents);
    expect(hi.monthly.operatingProfitCents).toBeLessThanOrEqual(r.monthly.operatingProfitCents);
    expect(hi.courier.netHourlyCents).toBeGreaterThanOrEqual(2000); // floors re-price pay instead of eroding courier net
  });
  it("D-016 regression: retired v1 policies lose money in the default scenario", () => {
    const v1 = simulate({ ...DEFAULT_SCENARIO, pricing: PILOT_PRICING_V1, compensation: PILOT_COMPENSATION_V1 });
    expect(v1.monthly.operatingProfitCents).toBeLessThan(0);
    expect(r.monthly.operatingProfitCents).toBeGreaterThan(0);
    expect(r.courier.netHourlyCents).toBeGreaterThanOrEqual(2000);
    expect(r.courier.netHourlyCents).toBeLessThanOrEqual(2500);
  });
  it("break-even is found and is below the income-target volume", () => {
    const be = breakEven(DEFAULT_SCENARIO);
    expect(be.breakEvenDailyDeliveries).not.toBeNull();
    if (be.incomeTargetDailyDeliveries !== null) expect(be.incomeTargetDailyDeliveries).toBeGreaterThanOrEqual(be.breakEvenDailyDeliveries!);
  });
  it("assessTargets: floor met counts, deadhead is a cap", () => {
    const a = assessTargets(r);
    const dh = a.rows.find((x) => x.key === "deadhead")!;
    expect(dh.met).toBe(r.courier.deadheadRatio <= 0.2);
    const fi = assessTargets({ ...r, monthly: { ...r.monthly, founderTotalIncomeCents: 900000 } }).rows.find((x) => x.key === "founder_income")!;
    expect(fi.met).toBe(true); // exceeding the range is fine
    const low = assessTargets({ ...r, monthly: { ...r.monthly, founderTotalIncomeCents: 100000 } }).rows.find((x) => x.key === "founder_income")!;
    expect(low.met).toBe(false);
  });
  it("sweep covers the grid", () => expect(sweep(DEFAULT_SCENARIO, [1, 5], [10, 50])).toHaveLength(4));
});

describe("agent runtime governance (B15)", () => {
  const records: AgentRunRecord[] = [];
  const deps = (killed = false): RuntimeDeps => ({ isKilled: () => killed, record: (x) => { records.push(x); }, mode: "simulated" });
  const def = agentByCode("CLARA")!;
  const ctx = { organizationId: null, trigger: "exception.opened", input: { kind: "late_delivery", orderRef: "R-1" }, now: new Date() };
  it("roster has 8 agents, none granted a forbidden capability", () => {
    expect(AGENTS).toHaveLength(8);
    for (const a of AGENTS) expect(a.capabilities.every((c) => c.startsWith("read.") || c.startsWith("propose."))).toBe(true);
  });
  it("proposes a capture-only draft", async () => {
    const run = await runAgent(def, ctx, SIMULATED_BRAINS.CLARA!, deps());
    expect(run.status).toBe("proposed");
    expect((run.proposal!.payload as { status: string }).status).toBe("draft_capture_only");
    expect(run.mode).toBe("simulated");
  });
  it("kill switch stops the run before the brain is called", async () => {
    let called = false;
    const run = await runAgent(def, ctx, () => { called = true; throw new Error("x"); }, deps(true));
    expect(run.status).toBe("killed");
    expect(called).toBe(false);
  });
  it("denies unsubscribed triggers", async () => {
    expect((await runAgent(def, { ...ctx, trigger: "schedule.daily" }, SIMULATED_BRAINS.CLARA!, deps())).status).toBe("denied");
  });
  it("denies forbidden actions even with a granted capability", async () => {
    for (const action of ["pricing_policy.change", "ledger.transfer", "payout.execute", "agent_policy.modify", "dispatch.live"]) {
      const run = await runAgent(def, ctx, () => ({ action, capability: "propose.message_draft", payload: {}, confidence: 1, evidence: ["x"], estimatedCostCents: 0 }), deps());
      expect(run.status).toBe("denied");
      expect(run.denialReason).toMatch(/forbidden/);
    }
  });
  it("denies ungranted capability and over-budget cost", async () => {
    const cap = await runAgent(def, ctx, () => ({ action: "x", capability: "read.ledger", payload: {}, confidence: 1, evidence: ["x"], estimatedCostCents: 0 }), deps());
    expect(cap.denialReason).toMatch(/not granted/);
    const cost = await runAgent(def, ctx, () => ({ action: "x", capability: "propose.message_draft", payload: {}, confidence: 1, evidence: ["x"], estimatedCostCents: 9999 }), deps());
    expect(cost.denialReason).toMatch(/exceeds limit/);
  });
  it("escalates low confidence to a human", async () => {
    const run = await runAgent(def, ctx, () => ({ action: "x", capability: "propose.message_draft", payload: {}, confidence: 0.2, evidence: ["x"], estimatedCostCents: 0 }), deps());
    expect(run.status).toBe("escalated");
  });
  it("requires decision evidence and bounds retries", async () => {
    let n = 0;
    const run = await runAgent(def, ctx, () => { n++; return { action: "x", capability: "propose.message_draft", payload: {}, confidence: 1, evidence: [], estimatedCostCents: 0 }; }, deps());
    expect(run.status).toBe("failed");
    expect(run.attempts).toBe(def.maxRetries + 1);
    expect(n).toBe(def.maxRetries + 1);
    expect(run.denialReason).toMatch(/evidence/);
  });
  it("recovers after a transient failure within the retry budget", async () => {
    let n = 0;
    const flaky: AgentDefinition = { ...def };
    const run = await runAgent(flaky, ctx, () => { if (n++ === 0) throw new Error("timeout"); return SIMULATED_BRAINS.CLARA!(flaky, ctx); }, deps());
    expect(run.status).toBe("proposed");
    expect(run.attempts).toBe(2);
  });
  it("records every run", () => expect(records.length).toBeGreaterThanOrEqual(10));
  it("FINN flags an unbalanced ledger; recovery brain escalates when retries are exhausted", async () => {
    const finn = await runAgent(agentByCode("FINN")!, { ...ctx, trigger: "schedule.daily", input: { trialBalanceCents: 5, unbalancedEntries: 1 } }, SIMULATED_BRAINS.FINN!, deps());
    expect(finn.proposal!.action).toBe("reconciliation.investigate");
    const recs = (recoveryBrain("courier_no_show", 3, 3)({} as AgentDefinition, ctx) as { payload: { requiresHuman: boolean }[] }).payload;
    expect(recs.some((x) => x.requiresHuman)).toBe(true);
  });
});

describe("recovery recommendations (B11)", () => {
  it("escalates to a human once retries are exhausted", () => {
    const r = recommendRecovery("recipient_unavailable", { retryCount: 2, maxRetries: 2 });
    expect(r.some((x) => x.requiresHuman)).toBe(true);
  });
  it("never recommends marking delivered without evidence", () => {
    const r = recommendRecovery("failed_proof", { retryCount: 0, maxRetries: 2 });
    expect(r.every((x) => x.rpc !== "force_order_status")).toBe(true);
  });
});

describe("network intelligence (B18)", () => {
  const hist = Array.from({ length: 28 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10), zone: "78209", orders: 10 + (i % 7) }));
  it("forecasts per weekday and labels as estimate", () => {
    const f = forecastDemand(hist, 7);
    expect(f.kind).toBe("estimate");
    expect(f.confidence).toBe(0.6);
    expect(f.zones[0]!.forecast).toHaveLength(7);
  });
  it("classifies coverage", () => {
    const g = coverageGaps([{ zone: "a", merchants: 1, deliveries: 1, contributionCents: 1, onTimeRate: 1, availableCourierHours: 5, demandCourierHours: 10 }]);
    expect(g[0]!.status).toBe("shortage");
  });
  it("expansion requires every gate and territory sales stay disabled", () => {
    const ok = { committedRecurringDailyOrders: 30, deliveryDensityPerSqMi: 2, avgRouteContributionCents: 300, qualifiedCourierHours: 50, requiredCourierHours: 40, onTimeRate: 0.97, workingCapitalCents: 10, requiredWorkingCapitalCents: 5, opsReadinessPass: true };
    expect(expansionRecommendation(ok).recommend).toBe(true);
    expect(expansionRecommendation({ ...ok, opsReadinessPass: false }).recommend).toBe(false);
    expect(expansionRecommendation(ok).territoryCommercialization).toMatch(/disabled/);
  });
});

describe("CSV import (B05)", () => {
  const H = "merchant_reference,pickup_address,pickup_postal_code,dropoff_address,dropoff_postal_code,recipient_name,recipient_phone,package_count";
  it("parses quoted fields and CRLF", () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n1,2,3')).toEqual([["a", "b,c", 'd "e"'], ["1", "2", "3"]]);
  });
  it("accepts a valid file", () => {
    const r = validateOrderCsv(`${H}\nR1,100 Main Street,78210,200 Broadway St,78209,Ana,210-555-0101,2\n`);
    expect(r.errors).toEqual([]);
    expect(r.rows[0]!.package_count).toBe(2);
  });
  it("is all-or-nothing and reports row numbers", () => {
    const r = validateOrderCsv(`${H}\nR1,100 Main Street,78210,200 Broadway St,78209,Ana,210-555-0101,1\nR2,100 Main Street,7821,200 Broadway St,78209,Bo,210-555-0102,1\nR1,100 Main Street,78210,200 Broadway St,78209,Cy,210-555-0103,1`);
    expect(r.rows).toEqual([]);
    expect(r.errors.map((e) => e.row)).toEqual([3, 4]);
  });
  it("rejects missing headers", () => expect(validateOrderCsv("merchant_reference\nR1").errors[0]!.message).toMatch(/missing column/));
});
