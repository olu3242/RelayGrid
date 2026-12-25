import { DEFAULT_SCENARIO, simulate, type ScenarioConfig } from "../simulation/sim";
import {
  ASSUMPTION_REGISTRY, founderEconomics, INCOME_TARGETS_CENTS, PLANNING_CONSERVATIVE, targetRequirements,
  type AssumptionSet, type ExpenseLine, type FounderMetrics,
} from "./founder";

/**
 * B76 founder financial sustainability. Extends the B32 registry and engine (one engine, one set of inputs); every figure
 * is SIMULATED from labelled assumptions. What B76 adds:
 *  - expense evidence classes (actual / quoted / estimated / synthetic), kept separate and never mixed into one total;
 *  - a founder workload model (administration, merchant acquisition, support, reconciliation, operational intervention)
 *    that scales with deliveries, merchants and operating days, replacing the flat B32 admin hours for this analysis;
 *  - founder driving scenarios in hours per WEEK (0, 10, 20, 30, 40, 46), driven "founder first" (sim mode founder_first);
 *  - a double-counting check on founder compensation;
 *  - a sensitivity matrix for $3k-$10k/month income objectives and the minimum sustainable configuration of each;
 *  - lever analysis: what price, volume, productivity or cost change closes the gap when a target is not sustainable.
 * Nothing here makes viability: an unreachable target is reported as unreachable with the gap quantified.
 */

// ------------------------------------------------------------------------------------------------ evidence classes
export type ExpenseEvidence = "actual" | "quoted" | "estimated" | "synthetic";
export const EVIDENCE_CLASSES: ExpenseEvidence[] = ["actual", "quoted", "estimated", "synthetic"];

/** actual = an invoice or ledger posting; quoted = a written vendor quote; estimated = a labelled planning figure;
 *  synthetic = a local demo/seed value. No line in the repository is actual or quoted: no invoice or quote exists. */
export function evidenceOf(line: ExpenseLine & { evidence?: ExpenseEvidence }, set: AssumptionSet): ExpenseEvidence {
  if (line.evidence) return line.evidence;
  if (set.kind === "historical") return "synthetic";
  return "estimated";
}

export function expensesByEvidence(set: AssumptionSet) {
  const out = Object.fromEntries(EVIDENCE_CLASSES.map((c) => [c, { fixedMonthlyCents: 0, founderFixedMonthlyCents: 0, founderPerMileCents: 0, lines: 0 }])) as
    Record<ExpenseEvidence, { fixedMonthlyCents: number; founderFixedMonthlyCents: number; founderPerMileCents: number; lines: number }>;
  for (const l of set.lines) {
    const c = out[evidenceOf(l, set)];
    c.lines++;
    if (l.basis === "fixed") c.fixedMonthlyCents += l.amountCents;
    if (l.basis === "founder_fixed") c.founderFixedMonthlyCents += l.amountCents;
    if (l.basis === "founder_per_mile") c.founderPerMileCents += l.amountCents;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ workload
/** Labelled planning assumptions (D-052 pending: the founder confirms them). Hours are founder hours, not courier hours. */
export interface FounderWorkload {
  version: string;
  adminHoursPerWeek: number;                 // email, compliance, payroll, planning
  acquisitionHoursPerWeek: number;           // founder-led merchant conversations (no automated outreach)
  accountManagementHoursPerMerchantWeek: number;
  supportMinutesPerDelivery: number;         // customer/merchant questions, tracking issues
  reconciliationHoursPerWeek: number;        // settlement, payouts, ledger review
  reconciliationMinutesPerMerchantWeek: number; // invoicing and statements
  dispatchOversightMinutesPerDay: number;    // watching the queue, approvals the system escalates
  interventionMinutesPerException: number;   // failed attempts, returns, disputes
  exceptionRate: number;                     // share of deliveries needing founder intervention
}
export const WORKLOAD_PLANNING_V1: FounderWorkload = {
  version: "fw-planning-v1", adminHoursPerWeek: 3, acquisitionHoursPerWeek: 4, accountManagementHoursPerMerchantWeek: 0.5,
  supportMinutesPerDelivery: 1.5, reconciliationHoursPerWeek: 1.5, reconciliationMinutesPerMerchantWeek: 10,
  dispatchOversightMinutesPerDay: 30, interventionMinutesPerException: 15, exceptionRate: 0.03,
};

export const WEEKS_PER_MONTH = 52 / 12;

export interface WorkloadBreakdown {
  administration: number; merchantAcquisition: number; support: number; reconciliation: number; operationalIntervention: number; total: number;
}
/** Founder non-driving hours per month. */
export function workloadHours(w: FounderWorkload, deliveredPerMonth: number, merchants: number, operatingDays: number): WorkloadBreakdown {
  const r = (x: number) => Math.round(x * 10) / 10;
  const administration = w.adminHoursPerWeek * WEEKS_PER_MONTH;
  const merchantAcquisition = (w.acquisitionHoursPerWeek + w.accountManagementHoursPerMerchantWeek * merchants) * WEEKS_PER_MONTH;
  const support = (w.supportMinutesPerDelivery * deliveredPerMonth) / 60;
  const reconciliation = (w.reconciliationHoursPerWeek + (w.reconciliationMinutesPerMerchantWeek * merchants) / 60) * WEEKS_PER_MONTH;
  const operationalIntervention = (w.dispatchOversightMinutesPerDay * operatingDays + w.interventionMinutesPerException * w.exceptionRate * deliveredPerMonth) / 60;
  const b = { administration: r(administration), merchantAcquisition: r(merchantAcquisition), support: r(support), reconciliation: r(reconciliation),
    operationalIntervention: r(operationalIntervention) };
  return { ...b, total: r(administration + merchantAcquisition + support + reconciliation + operationalIntervention) };
}

// ------------------------------------------------------------------------------------------------ limits & density
/** What "sustainable" means here. Driving ≤ 20 h/week is the mandate's target; the total-hours cap is a labelled planning
 *  limit (D-052 pending). A configuration that misses any limit is reported, never counted as sustainable. */
export const SUSTAINABILITY_LIMITS = {
  maxFounderDrivingHoursPerWeek: 20, maxFounderTotalHoursPerWeek: 50, maxUnfulfilledShare: 0.02, minCourierNetHourlyCents: 2000,
  maxDeliveriesPerMerchantDay: 6, // a small San Antonio merchant: labelled assumption, not demand evidence
} as const;

export const DRIVING_HOURS_PER_WEEK = [0, 10, 20, 30, 40, 46] as const;
export const OPERATING_DAYS = [20, 22, 26, 30] as const;
export const DAILY_VOLUMES = [5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90, 100] as const;
export const MERCHANT_COUNTS = [1, 2, 3, 5, 8, 10, 12, 15, 17, 20] as const;

/** Realistic density: orders per scheduled route grow with volume (more orders per zone and slot), capped at the
 *  default 4 that the B32 baseline assumes at 45/day. Labelled assumption; L28 distances are APPROXIMATE. */
export function densityForVolume(daily: number) {
  const scheduled = Math.min(4, Math.max(1.2, Math.round((1 + daily / 15) * 10) / 10));
  return { scheduledRouteDensity: scheduled, onDemandRouteDensity: Math.max(1, Math.min(1.3, scheduled / 3)) };
}

// ------------------------------------------------------------------------------------------------ evaluation
export interface SustainabilityInput {
  dailyDeliveries: number; merchants: number; operatingDays: number; drivingHoursPerWeek: number;
  priceOverrideCents?: number | null; fixedOverheadMultiplier?: number; densityOverride?: number;
}

export interface SustainabilityResult extends SustainabilityInput {
  assumptions: string; workload: string;
  revenueCents: number; collectedCashCents: number; thirdPartyCourierCents: number; founderDrivingCompCents: number;
  founderVehicleCents: number; otherDirectCents: number; routeContributionCents: number; fixedOverheadCents: number;
  operatingProfitCents: number; receivablesCents: number; payablesCents: number; workingCapitalCents: number;
  reservesCents: number; distributableCents: number; founderEconomicIncomeCents: number;
  founderDrivingHoursPerWeek: number; founderWorkloadHoursPerWeek: number; founderTotalHoursPerWeek: number;
  effectiveFounderHourlyCents: number | null; workloadBreakdownMonthly: WorkloadBreakdown;
  unfulfilledShare: number; courierNetHourlyCents: number; deliveriesPerHour: number; deadheadRatio: number;
  doubleCount: { courierCompSplitOk: boolean; founderCompCountedOnce: boolean };
  sustainable: boolean; violations: string[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;

export function evaluate(input: SustainabilityInput, a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1,
  base: ScenarioConfig = DEFAULT_SCENARIO): SustainabilityResult {
  const daysPerWeek = input.operatingDays / WEEKS_PER_MONTH;
  const density = input.densityOverride !== undefined
    ? { scheduledRouteDensity: input.densityOverride, onDemandRouteDensity: Math.max(1, Math.min(1.3, input.densityOverride / 3)) }
    : densityForVolume(input.dailyDeliveries);
  const scaled: AssumptionSet = input.fixedOverheadMultiplier === undefined ? a
    : { ...a, lines: a.lines.map((l) => (l.basis === "fixed" ? { ...l, amountCents: Math.round(l.amountCents * input.fixedOverheadMultiplier!) } : l)) };
  const cfg: ScenarioConfig = { ...base, ...density, dailyDeliveries: input.dailyDeliveries, merchants: input.merchants, operatingDaysPerMonth: input.operatingDays,
    mode: "founder_first", founderHoursPerDay: input.drivingHoursPerWeek / daysPerWeek, priceOverrideCents: input.priceOverrideCents ?? base.priceOverrideCents };
  // the B32 engine with the caller's mode kept (founder_first); its flat admin hours are replaced by the workload model below
  const fe = founderEconomics(cfg, scaled, "B", { keepMode: true });
  const m: FounderMetrics = fe.metrics;
  const delivered = fe.sim.days.reduce((s, d) => s + d.delivered, 0);
  const workload = workloadHours(w, delivered, input.merchants, input.operatingDays);
  const drivingWeekly = r1(fe.sim.founder.minutes / 60 / WEEKS_PER_MONTH);
  const workloadWeekly = r1(workload.total / WEEKS_PER_MONTH);
  const totalMonthly = fe.sim.founder.minutes / 60 + workload.total;
  const totalWeekly = r1(totalMonthly / WEEKS_PER_MONTH);
  // founder compensation is a business expense inside courier comp (deducted once from contribution) and added back once in
  // founder income; vehicle costs are founder-borne (never in operating profit). Both identities are checked, not assumed.
  const courierCompSplitOk = m.thirdPartyCourierCompCents + m.founderDrivingCompCents === fe.sim.monthly.courierCompCents;
  const founderCompCountedOnce = m.founderEconomicIncomeCents === m.founderDrivingCompCents - m.founderVehicleExpensesCents + m.distributableCashCents
    && m.routeContributionCents === m.grossDeliveryRevenueCents - fe.sim.monthly.courierCompCents - m.otherDirectExpensesCents;
  const L = SUSTAINABILITY_LIMITS;
  const violations: string[] = [];
  if (drivingWeekly > L.maxFounderDrivingHoursPerWeek) violations.push(`founder drives ${drivingWeekly} h/week (limit ${L.maxFounderDrivingHoursPerWeek})`);
  if (totalWeekly > L.maxFounderTotalHoursPerWeek) violations.push(`founder works ${totalWeekly} h/week in total (limit ${L.maxFounderTotalHoursPerWeek})`);
  if (fe.sim.capacity.unfulfilledShare > L.maxUnfulfilledShare) violations.push(`${Math.round(fe.sim.capacity.unfulfilledShare * 1000) / 10}% of demand unserved (limit ${L.maxUnfulfilledShare * 100}%)`);
  if (fe.sim.courier.netHourlyCents < L.minCourierNetHourlyCents) violations.push(`courier net $${(fe.sim.courier.netHourlyCents / 100).toFixed(2)}/h below $${L.minCourierNetHourlyCents / 100}`);
  if (input.dailyDeliveries > input.merchants * L.maxDeliveriesPerMerchantDay) violations.push(`${input.dailyDeliveries}/day needs more than ${L.maxDeliveriesPerMerchantDay}/merchant/day from ${input.merchants} merchant(s)`);
  if (m.operatingProfitCents < 0) violations.push("operating loss");
  if (!courierCompSplitOk || !founderCompCountedOnce) violations.push("compensation identity failed (double count)");
  return {
    ...input, assumptions: scaled.version + (input.fixedOverheadMultiplier !== undefined ? `×${input.fixedOverheadMultiplier}` : ""), workload: w.version,
    revenueCents: m.grossDeliveryRevenueCents, collectedCashCents: m.cashCollectedCents, thirdPartyCourierCents: m.thirdPartyCourierCompCents,
    founderDrivingCompCents: m.founderDrivingCompCents, founderVehicleCents: m.founderVehicleExpensesCents, otherDirectCents: m.otherDirectExpensesCents,
    routeContributionCents: m.routeContributionCents, fixedOverheadCents: m.fixedOverheadCents, operatingProfitCents: m.operatingProfitCents,
    receivablesCents: m.unsettledReceivablesCents, payablesCents: m.cashPayableCents, workingCapitalCents: m.workingCapitalCents,
    reservesCents: m.requiredReservesCents, distributableCents: m.distributableCashCents, founderEconomicIncomeCents: m.founderEconomicIncomeCents,
    founderDrivingHoursPerWeek: drivingWeekly, founderWorkloadHoursPerWeek: workloadWeekly, founderTotalHoursPerWeek: totalWeekly,
    effectiveFounderHourlyCents: totalMonthly > 0 ? Math.round(m.founderEconomicIncomeCents / totalMonthly) : null, workloadBreakdownMonthly: workload,
    unfulfilledShare: fe.sim.capacity.unfulfilledShare, courierNetHourlyCents: fe.sim.courier.netHourlyCents, deliveriesPerHour: fe.sim.courier.deliveriesPerHour,
    deadheadRatio: fe.sim.courier.deadheadRatio, doubleCount: { courierCompSplitOk, founderCompCountedOnce },
    sustainable: violations.length === 0, violations,
  };
}

/** Fewest merchants that can supply a volume at the per-merchant cap (≥ 1). */
export const merchantsFor = (daily: number) => Math.max(1, Math.ceil(daily / SUSTAINABILITY_LIMITS.maxDeliveriesPerMerchantDay));

// ------------------------------------------------------------------------------------------------ driving scenarios
export function drivingScenarios(daily = 45, operatingDays = 22, a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1) {
  return DRIVING_HOURS_PER_WEEK.map((h) => evaluate({ dailyDeliveries: daily, merchants: Math.max(merchantsFor(daily), 8), operatingDays, drivingHoursPerWeek: h }, a, w));
}

// ------------------------------------------------------------------------------------------------ minimum sustainable configuration
export interface MinimumConfig {
  targetCents: number; drivingHoursPerWeek: number; reachable: boolean;
  config: SustainabilityResult | null;
  /** best result found within the tested ranges (highest founder income among sustainable configurations) when unreachable */
  bestSustainable: SustainabilityResult | null;
  /** why the target is not met at the largest tested volume, for each operating-day setting */
  blockingReasons: string[];
  /** the smallest configuration that meets the income objective if the founder-hour limits are set aside (all other limits
   *  kept): what heavy driving would earn, shown so the cost in founder hours is explicit. Never counted as sustainable. */
  ignoringFounderHours: SustainabilityResult | null;
}

const founderHourViolation = (v: string) => v.startsWith("founder drives") || v.startsWith("founder works");

/**
 * Smallest daily volume (then fewest operating days) at which the income objective is met by a SUSTAINABLE configuration
 * for a founder driving budget. Merchants = the fewest that can supply the volume (≤ 20). Searched over the mandated ranges
 * only (5-100/day, 1-20 merchants, 20/22/26/30 days); nothing outside them is reported as reachable.
 */
export function minimumSustainable(targetCents: number, drivingHoursPerWeek: number, a: AssumptionSet = PLANNING_CONSERVATIVE,
  w: FounderWorkload = WORKLOAD_PLANNING_V1, cache = new Map<string, SustainabilityResult>()): MinimumConfig {
  const run = (daily: number, days: number) => {
    const k = `${a.version}|${w.version}|${daily}|${days}|${drivingHoursPerWeek}`;
    if (!cache.has(k)) cache.set(k, evaluate({ dailyDeliveries: daily, merchants: Math.min(20, merchantsFor(daily)), operatingDays: days, drivingHoursPerWeek }, a, w));
    return cache.get(k)!;
  };
  let best: SustainabilityResult | null = null, loose: SustainabilityResult | null = null;
  for (const daily of DAILY_VOLUMES) for (const days of OPERATING_DAYS) {
    const x = run(daily, days);
    if (!loose && x.founderEconomicIncomeCents >= targetCents && x.violations.every(founderHourViolation)) loose = x;
    if (x.sustainable && (!best || x.founderEconomicIncomeCents > best.founderEconomicIncomeCents)) best = x;
    if (x.sustainable && x.founderEconomicIncomeCents >= targetCents)
      return { targetCents, drivingHoursPerWeek, reachable: true, config: x, bestSustainable: x, blockingReasons: [], ignoringFounderHours: loose ?? x };
  }
  const top = DAILY_VOLUMES[DAILY_VOLUMES.length - 1]!;
  const blockingReasons = OPERATING_DAYS.map((d) => {
    const x = run(top, d);
    const parts = [...x.violations];
    if (x.founderEconomicIncomeCents < targetCents) parts.push(`income $${(x.founderEconomicIncomeCents / 100).toFixed(0)} < target`);
    return `${top}/day, ${d} days: ${parts.join("; ") || "meets every limit"}`;
  });
  return { targetCents, drivingHoursPerWeek, reachable: false, config: null, bestSustainable: best, blockingReasons, ignoringFounderHours: loose };
}

export function sensitivityMatrix(a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1) {
  const cache = new Map<string, SustainabilityResult>();
  return INCOME_TARGETS_CENTS.flatMap((t) => DRIVING_HOURS_PER_WEEK.map((h) => minimumSustainable(t, h, a, w, cache)));
}

/** Merchants × operating days at a founder driving budget: the highest founder income each merchant base can supply. */
export function merchantDayGrid(drivingHoursPerWeek = 20, a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1) {
  return MERCHANT_COUNTS.flatMap((merchants) => OPERATING_DAYS.map((days) => {
    const daily = Math.max(5, Math.min(100, merchants * SUSTAINABILITY_LIMITS.maxDeliveriesPerMerchantDay));
    const x = evaluate({ dailyDeliveries: daily, merchants, operatingDays: days, drivingHoursPerWeek }, a, w);
    return { merchants, operatingDays: days, dailyDeliveries: daily, founderEconomicIncomeCents: x.founderEconomicIncomeCents,
      operatingProfitCents: x.operatingProfitCents, founderTotalHoursPerWeek: x.founderTotalHoursPerWeek, sustainable: x.sustainable, violations: x.violations };
  }));
}

// ------------------------------------------------------------------------------------------------ levers
export interface LeverResult { lever: "price" | "volume" | "productivity" | "fixed_cost"; required: string; value: number | null; result: SustainabilityResult | null;
  /** when not reachable: what stops it at the end of the search range */
  blockedBy?: string[] }

/**
 * For a target at a driving budget, from a reference configuration: the single change of each lever (others held) that
 * reaches the target sustainably. Levers move only what the business controls: merchant price (courier floors unchanged),
 * volume (merchants grow with it), productivity (orders per route) and fixed overhead. null = not reachable by that lever
 * within its search range; courier pay is never a lever.
 */
export function leversFor(targetCents: number, drivingHoursPerWeek: number, ref: Omit<SustainabilityInput, "drivingHoursPerWeek"> = { dailyDeliveries: 45, merchants: 8, operatingDays: 22 },
  a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1): { reference: SustainabilityResult; levers: LeverResult[] } {
  const reference = evaluate({ ...ref, drivingHoursPerWeek }, a, w);
  const ok = (x: SustainabilityResult) => x.founderEconomicIncomeCents >= targetCents && x.sustainable;
  const blocked = (x: SustainabilityResult) => [...x.violations, ...(x.founderEconomicIncomeCents < targetCents ? [`income below target by ${Math.round((targetCents - x.founderEconomicIncomeCents) / 100)} USD/month`] : [])];
  const levers: LeverResult[] = [];
  // price: absolute per-order price, searched upward from the policy's average in 50-cent steps (to +100%)
  const basePrice = simulate({ ...DEFAULT_SCENARIO, ...densityForVolume(ref.dailyDeliveries), dailyDeliveries: ref.dailyDeliveries, operatingDaysPerMonth: ref.operatingDays });
  const deliveredBase = basePrice.days.reduce((s, d) => s + d.delivered, 0);
  const p0 = deliveredBase ? Math.round(basePrice.monthly.revenueCents / deliveredBase) : 1649;
  let price: LeverResult = { lever: "price", required: "not reachable up to +100% price", value: null, result: null };
  for (let p = p0; p <= p0 * 2; p += 50) {
    const x = evaluate({ ...ref, drivingHoursPerWeek, priceOverrideCents: p }, a, w);
    price.blockedBy = blocked(x);
    if (ok(x)) { price = { lever: "price", required: `average price $${(p / 100).toFixed(2)} (+${Math.round(((p - p0) / p0) * 100)}% vs $${(p0 / 100).toFixed(2)})`, value: p, result: x, blockedBy: [] }; break; }
  }
  levers.push(price);
  // volume: daily deliveries up to 200 with merchants growing at the per-merchant cap (beyond the 1-20 merchant range is flagged)
  let vol: LeverResult = { lever: "volume", required: "not reachable up to 200/day", value: null, result: null };
  for (let v = ref.dailyDeliveries; v <= 200; v += 5) {
    const x = evaluate({ ...ref, dailyDeliveries: v, merchants: Math.max(ref.merchants, merchantsFor(v)), drivingHoursPerWeek }, a, w);
    vol.blockedBy = blocked(x);
    if (ok(x)) { vol = { lever: "volume", required: `${v}/day (${Math.max(ref.merchants, merchantsFor(v))} merchants${merchantsFor(v) > 20 ? ", beyond the 20-merchant range" : ""})`, value: v, result: x, blockedBy: [] }; break; }
  }
  levers.push(vol);
  // productivity: orders per scheduled route above the volume-derived density
  let prod: LeverResult = { lever: "productivity", required: "not reachable up to 8 orders per scheduled route", value: null, result: null };
  for (let d = densityForVolume(ref.dailyDeliveries).scheduledRouteDensity; d <= 8; d = Math.round((d + 0.5) * 10) / 10) {
    const x = evaluate({ ...ref, drivingHoursPerWeek, densityOverride: d }, a, w);
    prod.blockedBy = blocked(x);
    if (ok(x)) { prod = { lever: "productivity", required: `${d} orders per scheduled route (${x.deliveriesPerHour} deliveries/h)`, value: d, result: x, blockedBy: [] }; break; }
  }
  levers.push(prod);
  // fixed cost: overhead multiplier down to zero
  let cost: LeverResult = { lever: "fixed_cost", required: "not reachable even at $0 fixed overhead", value: null, result: null };
  for (let k = 1; k >= 0; k = Math.round((k - 0.05) * 100) / 100) {
    const x = evaluate({ ...ref, drivingHoursPerWeek, fixedOverheadMultiplier: k }, a, w);
    cost.blockedBy = blocked(x);
    if (ok(x)) { cost = { lever: "fixed_cost", required: `fixed overhead ×${k} (${Math.round((1 - k) * 100)}% cut)`, value: k, result: x, blockedBy: [] }; break; }
  }
  levers.push(cost);
  return { reference, levers };
}

// ------------------------------------------------------------------------------------------------ reconciliation
/** B63 minimum volumes (model B, flat admin hours, fixed density 4) vs B76 (founder-first driving budget, workload model,
 *  volume-derived density). Changed inputs are listed so a changed answer is explained, not silently replaced. */
export function reconcileWithB63(a: AssumptionSet = PLANNING_CONSERVATIVE, w: FounderWorkload = WORKLOAD_PLANNING_V1) {
  const b63 = targetRequirements(DEFAULT_SCENARIO, a).find((x) => x.model === "B")!;
  const cache = new Map<string, SustainabilityResult>();
  const rows = INCOME_TARGETS_CENTS.map((t) => {
    const old = b63.targets.find((x) => x.targetCents === t)!;
    const at30 = minimumSustainable(t, 30, a, w, cache), at20 = minimumSustainable(t, 20, a, w, cache);
    return { targetCents: t, b63Daily: old.reachable ? old.daily : null, b63FounderHoursPerMonth: old.reachable ? old.founderHoursPerMonth : null,
      b76DailyAt30hDriving: at30.config?.dailyDeliveries ?? null, b76DailyAt20hDriving: at20.config?.dailyDeliveries ?? null,
      b76TotalHoursPerWeekAt20h: at20.config?.founderTotalHoursPerWeek ?? null };
  });
  return {
    rows,
    changedInputs: [
      { input: "founder driving", b63: `mixed mode: up to ${DEFAULT_SCENARIO.founderHoursPerDay} h/day, founder only fills courier declines`, b76: "founder_first: founder drives first, within a weekly budget (0-46 h/week)" },
      { input: "founder non-driving hours", b63: `flat ${a.adminHoursPerDay.B} h/operating day (model B)`, b76: `${w.version}: administration, acquisition, support, reconciliation, intervention, scaling with deliveries, merchants and days` },
      { input: "route density", b63: `fixed ${DEFAULT_SCENARIO.scheduledRouteDensity} orders per scheduled route at every volume`, b76: "volume-derived (1.2 at 5/day rising to 4 at ≥45/day)" },
      { input: "merchants", b63: `volume ÷ ${DEFAULT_SCENARIO.dailyDeliveries / DEFAULT_SCENARIO.merchants} per merchant`, b76: `≤ ${SUSTAINABILITY_LIMITS.maxDeliveriesPerMerchantDay}/merchant/day, 1-20 merchants` },
      { input: "sustainability", b63: "income only", b76: `income AND driving ≤ ${SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek} h/wk, total ≤ ${SUSTAINABILITY_LIMITS.maxFounderTotalHoursPerWeek} h/wk, unserved ≤ 2%, courier net ≥ $20/h, no operating loss` },
    ],
  };
}

export const SUSTAINABILITY_REGISTRY = { assumptions: ASSUMPTION_REGISTRY.map((x) => x.version), workload: [WORKLOAD_PLANNING_V1.version] };
