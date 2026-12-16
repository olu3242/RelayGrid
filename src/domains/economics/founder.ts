import { breakEven, DEFAULT_SCENARIO, simulate, solveDailyVolume, type ScenarioConfig, type SimulationResult } from "../simulation/sim";

/**
 * B32 founder economics. One versioned assumptions registry (resolves L11), three operating models, 18 metrics,
 * sensitivity / stress analysis and decision calculators. Everything here is SIMULATED from labelled assumptions;
 * no figure is an actual result. Conventions (documented in docs/FOUNDER-ECONOMICS.md):
 *  - The founder drives a personal vehicle. Founder driving compensation is a business expense (courier pay at the same
 *    floors as any courier); the founder's vehicle expenses are founder-borne and reduce founder economic income, not
 *    operating profit. Counting them in both places would double-count them.
 *  - Per-order processing, cargo insurance and exception reserve come from the pricing policy (variable costs) and may
 *    not be repeated as fixed lines in the same scope.
 *  - Tips are pass-through to whoever delivered; shown separately, excluded from revenue, courier minimums and founder
 *    economic income.
 */
export const EXPENSE_CATEGORIES = [
  "commercial_insurance", "vehicle_insurance_allocation", "registration_compliance", "software_hosting", "database_services", "mapping",
  "communication", "ai_inference", "payment_processing", "screening", "accounting", "vehicle_operating", "fuel", "maintenance",
  "merchant_acquisition", "refunds", "disputes", "working_capital", "contingency",
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

/** fixed: business overhead per month. founder_fixed / founder_per_mile: founder-borne vehicle costs. pricing_policy: inside
 *  per-order variable costs (not added again). working_capital_rate: annual cost of financing working capital (bps).
 *  per_order: business cost per delivered order not covered by the pricing policy. */
export type ExpenseBasis = "fixed" | "per_order" | "founder_fixed" | "founder_per_mile" | "pricing_policy" | "working_capital_rate";

export interface ExpenseLine { category: ExpenseCategory; scope: string; basis: ExpenseBasis; amountCents: number; note: string }

export interface AssumptionSet {
  version: string;
  label: string;
  kind: "planning" | "historical";
  status: "active" | "reference";
  lines: ExpenseLine[];
  reserveMonthsOfFixedOverhead: number; // operating reserve target
  reserveBuildMonths: number; // months to fund the reserve from profit
  taxSetAsideBps: number; // set aside from positive operating profit before distribution
  adminHoursPerDay: Record<OperatingModelCode, number>;
  tipCentsPerDelivery: number; // no tip data exists: default 0
}

const fixed = (category: ExpenseCategory, scope: string, dollars: number, note: string): ExpenseLine => ({ category, scope, basis: "fixed", amountCents: Math.round(dollars * 100), note });
const policy = (category: ExpenseCategory, scope: string, note: string): ExpenseLine => ({ category, scope, basis: "pricing_policy", amountCents: 0, note });

/** Conservative planning scenario ($1,200/month fixed overhead). Labelled assumptions, not quotes or invoices. */
export const PLANNING_CONSERVATIVE: AssumptionSet = {
  version: "fa-planning-conservative-v1",
  label: "Conservative planning scenario ($1,200/mo fixed overhead)",
  kind: "planning", status: "active",
  lines: [
    fixed("commercial_insurance", "general liability + hired/non-owned auto", 250, "estimate; no quote obtained"),
    policy("commercial_insurance", "cargo per order", "insurance_cents_per_order in pricing policy"),
    { category: "vehicle_insurance_allocation", scope: "founder personal auto business-use rider", basis: "founder_fixed", amountCents: 9000, note: "founder-borne estimate" },
    fixed("registration_compliance", "LLC, permits, registered agent", 40, "estimate"),
    fixed("software_hosting", "app hosting", 60, "estimate; free tiers may apply"),
    fixed("database_services", "managed Postgres", 25, "estimate"),
    fixed("mapping", "routing/geocoding tier", 30, "estimate; OSRM self-host is $0 + hosting"),
    fixed("communication", "phone, data, SMS", 60, "estimate"),
    fixed("ai_inference", "model inference", 0, "disabled by default; deterministic fallback"),
    policy("payment_processing", "card processing", "processing_fee_bps + fixed in pricing policy"),
    fixed("screening", "courier background checks (~3/mo)", 105, "estimate; no vendor contracted"),
    fixed("accounting", "bookkeeping + tax prep allocation", 150, "estimate"),
    { category: "vehicle_operating", scope: "founder depreciation + tyres", basis: "founder_per_mile", amountCents: 12, note: "cents per mile, founder-borne" },
    { category: "fuel", scope: "founder fuel", basis: "founder_per_mile", amountCents: 13, note: "cents per mile at ~25 mpg, $3.25/gal" },
    { category: "maintenance", scope: "founder maintenance", basis: "founder_per_mile", amountCents: 7, note: "cents per mile" },
    fixed("merchant_acquisition", "samples, local listings, collateral", 300, "estimate; no paid outreach authorized"),
    policy("refunds", "refunds + credits", "exception_reserve_bps in pricing policy"),
    policy("disputes", "dispute losses", "exception_reserve_bps in pricing policy"),
    { category: "working_capital", scope: "cost of financing receivables", basis: "working_capital_rate", amountCents: 0, note: "annual bps; founder-funded at 0%" },
    fixed("contingency", "unplanned costs", 180, "~17.6% of other fixed lines"),
  ],
  reserveMonthsOfFixedOverhead: 2, reserveBuildMonths: 6, taxSetAsideBps: 2500,
  adminHoursPerDay: { A: 1.5, B: 2, C: 5 }, tipCentsPerDelivery: 0,
};

/** The synthetic local seed ($560/month: fixed_costs rows). Historical reference only — kept for reconciliation. */
export const HISTORICAL_SYNTHETIC_SEED: AssumptionSet = {
  ...PLANNING_CONSERVATIVE,
  version: "fa-historical-synthetic-seed-560",
  label: "Historical synthetic seed ($560/mo: local demo fixed_costs)",
  kind: "historical", status: "reference",
  lines: [
    fixed("commercial_insurance", "commercial auto + cargo insurance (seed)", 450, "seed row"),
    fixed("software_hosting", "software & hosting (seed)", 0, "seed row"),
    fixed("communication", "phone & data (seed)", 60, "seed row"),
    fixed("accounting", "bookkeeping (seed)", 50, "seed row"),
    policy("payment_processing", "card processing", "pricing policy"),
    { category: "fuel", scope: "founder fuel", basis: "founder_per_mile", amountCents: 13, note: "cents per mile" },
    { category: "vehicle_operating", scope: "founder depreciation + tyres", basis: "founder_per_mile", amountCents: 12, note: "cents per mile" },
    { category: "maintenance", scope: "founder maintenance", basis: "founder_per_mile", amountCents: 7, note: "cents per mile" },
  ],
};

export const ASSUMPTION_REGISTRY: AssumptionSet[] = [PLANNING_CONSERVATIVE, HISTORICAL_SYNTHETIC_SEED];

export interface AssumptionIssue { severity: "error" | "warning"; message: string }

/** Double-counting and consistency checks. Errors block use of an assumption set. */
export function validateAssumptions(a: AssumptionSet, vehicleCostCentsPerMile = DEFAULT_SCENARIO.vehicleCostCentsPerMile): AssumptionIssue[] {
  const issues: AssumptionIssue[] = [];
  const seen = new Set<string>();
  for (const l of a.lines) {
    const key = `${l.category}|${l.scope}`;
    if (seen.has(key)) issues.push({ severity: "error", message: `duplicate expense line ${l.category} (${l.scope})` });
    seen.add(key);
    if (l.amountCents < 0 || !Number.isInteger(l.amountCents)) issues.push({ severity: "error", message: `${l.category}: amounts are non-negative integer cents` });
  }
  const has = (c: ExpenseCategory, b: ExpenseBasis) => a.lines.some((l) => l.category === c && l.basis === b);
  for (const c of ["payment_processing"] as const)
    if (a.lines.some((l) => l.category === c && l.basis !== "pricing_policy"))
      issues.push({ severity: "error", message: `${c} is charged per order by the pricing policy; a separate line double-counts it` });
  for (const c of ["refunds", "disputes"] as const)
    if (has(c, "fixed") && has(c, "pricing_policy")) issues.push({ severity: "error", message: `${c} appears as fixed and as the pricing-policy exception reserve` });
  for (const c of ["fuel", "maintenance", "vehicle_operating"] as const)
    if (a.lines.some((l) => l.category === c && l.basis !== "founder_per_mile"))
      issues.push({ severity: "error", message: `${c}: courier vehicle costs are inside courier pay floors; only the founder's own miles are costed (founder_per_mile)` });
  const perMile = a.lines.filter((l) => l.basis === "founder_per_mile").reduce((s, l) => s + l.amountCents, 0);
  if (perMile > vehicleCostCentsPerMile)
    issues.push({ severity: "warning", message: `founder vehicle cost ${perMile}c/mi exceeds the ${vehicleCostCentsPerMile}c/mi used in courier pay floors` });
  if (a.lines.some((l) => l.category === "working_capital" && l.basis !== "working_capital_rate"))
    issues.push({ severity: "error", message: "working capital is a cash requirement, not an expense; only its financing cost may be costed" });
  return issues;
}

export const fixedOverheadCents = (a: AssumptionSet) => a.lines.filter((l) => l.basis === "fixed").reduce((s, l) => s + l.amountCents, 0);
const founderPerMile = (a: AssumptionSet) => a.lines.filter((l) => l.basis === "founder_per_mile").reduce((s, l) => s + l.amountCents, 0);
const founderFixed = (a: AssumptionSet) => a.lines.filter((l) => l.basis === "founder_fixed").reduce((s, l) => s + l.amountCents, 0);
const perOrder = (a: AssumptionSet) => a.lines.filter((l) => l.basis === "per_order").reduce((s, l) => s + l.amountCents, 0);
const wcRateBps = (a: AssumptionSet) => a.lines.filter((l) => l.basis === "working_capital_rate").reduce((s, l) => s + l.amountCents, 0);

// ------------------------------------------------------------------------------------------------ operating models
export type OperatingModelCode = "A" | "B" | "C";
export const OPERATING_MODELS: Record<OperatingModelCode, { label: string; apply: (c: ScenarioConfig) => ScenarioConfig }> = {
  A: { label: "A · founder-only (founder drives every route)", apply: (c) => ({ ...c, mode: "founder_only", founderHoursPerDay: Math.max(c.founderHoursPerDay, 9) }) },
  B: { label: "B · mixed (founder drives part-time, couriers cover the rest)", apply: (c) => ({ ...c, mode: "mixed" }) },
  C: { label: "C · non-driving founder (couriers drive; founder operates)", apply: (c) => ({ ...c, mode: "mixed", founderHoursPerDay: 0 }) },
};

// ------------------------------------------------------------------------------------------------ 18 metrics
export interface FounderMetrics {
  grossDeliveryRevenueCents: number; customerTipsCents: number; thirdPartyCourierCompCents: number; founderDrivingCompCents: number;
  founderVehicleExpensesCents: number; otherDirectExpensesCents: number; routeContributionCents: number; fixedOverheadCents: number;
  operatingProfitCents: number; cashCollectedCents: number; cashPayableCents: number; unsettledReceivablesCents: number;
  requiredReservesCents: number; workingCapitalCents: number; distributableCashCents: number; founderEconomicIncomeCents: number;
  founderWorkingHours: number; effectiveFounderHourlyCents: number | null;
}
export const METRIC_LABELS: Record<keyof FounderMetrics, string> = {
  grossDeliveryRevenueCents: "1 Gross delivery revenue", customerTipsCents: "2 Customer tips (pass-through, separate)",
  thirdPartyCourierCompCents: "3 Third-party courier compensation", founderDrivingCompCents: "4 Founder driving compensation",
  founderVehicleExpensesCents: "5 Founder vehicle expenses (founder-borne)", otherDirectExpensesCents: "6 Other direct expenses",
  routeContributionCents: "7 Route contribution", fixedOverheadCents: "8 Fixed overhead", operatingProfitCents: "9 Operating profit",
  cashCollectedCents: "10 Cash collected (month 1, cold start)", cashPayableCents: "11 Cash payable at month end",
  unsettledReceivablesCents: "12 Unsettled merchant receivables", requiredReservesCents: "13 Required reserves (target)",
  workingCapitalCents: "14 Working capital requirement", distributableCashCents: "15 Distributable cash estimate (steady month)",
  founderEconomicIncomeCents: "16 Founder economic income", founderWorkingHours: "17 Founder working hours / month",
  effectiveFounderHourlyCents: "18 Effective founder hourly earnings",
};

export interface FounderEconomics { model: OperatingModelCode; assumptions: string; metrics: FounderMetrics; sim: SimulationResult; issues: AssumptionIssue[] }

export function founderEconomics(base: ScenarioConfig, a: AssumptionSet, model: OperatingModelCode, opts: { keepMode?: boolean } = {}): FounderEconomics {
  // B76: keepMode runs the caller's configuration as given (e.g. founder_first driving budgets); model still selects admin hours
  const cfg = { ...(opts.keepMode ? base : OPERATING_MODELS[model].apply(base)), fixedOverheadMonthlyCents: fixedOverheadCents(a) };
  const sim = simulate(cfg);
  const m = sim.monthly, days = Math.max(sim.days.length, 1);
  const delivered = sim.days.reduce((s, d) => s + d.delivered, 0);
  const other = m.variableCostsCents + perOrder(a) * delivered;
  const contribution = m.revenueCents - m.courierCompCents - other;
  const fixedO = fixedOverheadCents(a);
  const receivables = Math.round((m.revenueCents * cfg.receivableDays) / 30);
  const payable = Math.round((m.courierCompCents * cfg.payableDays) / 30);
  const workingCapital = Math.max(0, receivables - payable);
  const wcCost = Math.round((workingCapital * wcRateBps(a)) / 10000 / 12);
  const operatingProfit = contribution - fixedO - wcCost;
  const reserves = fixedO * a.reserveMonthsOfFixedOverhead + Math.round(m.revenueCents * 0.02);
  const tax = operatingProfit > 0 ? Math.round((operatingProfit * a.taxSetAsideBps) / 10000) : 0;
  const distributable = Math.max(0, operatingProfit - tax - Math.round(reserves / Math.max(a.reserveBuildMonths, 1)));
  const vehicle = Math.round(sim.founder.miles * founderPerMile(a)) + (sim.founder.minutes > 0 ? founderFixed(a) : 0);
  const founderIncome = m.founderDrivingCents - vehicle + distributable;
  const hours = Math.round((sim.founder.minutes / 60 + a.adminHoursPerDay[model] * days) * 10) / 10;
  const metrics: FounderMetrics = {
    grossDeliveryRevenueCents: m.revenueCents, customerTipsCents: a.tipCentsPerDelivery * delivered,
    thirdPartyCourierCompCents: m.courierCompCents - m.founderDrivingCents, founderDrivingCompCents: m.founderDrivingCents,
    founderVehicleExpensesCents: vehicle, otherDirectExpensesCents: other, routeContributionCents: contribution, fixedOverheadCents: fixedO + wcCost,
    operatingProfitCents: operatingProfit,
    cashCollectedCents: Math.round((m.revenueCents * Math.max(0, 30 - cfg.receivableDays)) / 30), cashPayableCents: payable,
    unsettledReceivablesCents: receivables, requiredReservesCents: reserves, workingCapitalCents: workingCapital,
    distributableCashCents: distributable, founderEconomicIncomeCents: founderIncome, founderWorkingHours: hours,
    effectiveFounderHourlyCents: hours > 0 ? Math.round(founderIncome / hours) : null,
  };
  return { model, assumptions: a.version, metrics, sim, issues: validateAssumptions(a, cfg.vehicleCostCentsPerMile) };
}

// ------------------------------------------------------------------------------------------------ reconciliation (L11)
/** Previously reported figures (B13-B20 report) and the "50/day yields $6,500" claim, re-derived from the same engine. */
export const REPORTED_RESULTS = [
  { daily: 10, reportedOperatingProfitCents: -15200 }, { daily: 15, reportedOperatingProfitCents: 40500 },
  { daily: 45, reportedOperatingProfitCents: 382000 }, { daily: 70, reportedOperatingProfitCents: 674200 },
] as const;

export function reconcileReported(base: ScenarioConfig = DEFAULT_SCENARIO) {
  const legacy = (d: number) => simulate({ ...base, dailyDeliveries: d, fixedOverheadMonthlyCents: 120000 });
  const rows = REPORTED_RESULTS.map((r) => {
    const s = legacy(r.daily);
    const fe = founderEconomics({ ...base, dailyDeliveries: r.daily }, PLANNING_CONSERVATIVE, "B");
    return { daily: r.daily, reportedCents: r.reportedOperatingProfitCents, reproducedCents: s.monthly.operatingProfitCents,
      withinOneDollar: Math.abs(s.monthly.operatingProfitCents - r.reportedOperatingProfitCents) <= 100,
      legacyFounderTotalIncomeCents: s.monthly.founderTotalIncomeCents, founderEconomicIncomeCents: fe.metrics.founderEconomicIncomeCents };
  });
  const s50 = legacy(50), fe50 = founderEconomics({ ...base, dailyDeliveries: 50 }, PLANNING_CONSERVATIVE, "B");
  return {
    basis: "pilot-pricing-v2, pilot-courier-comp-v2, seed 42, 22 operating days, mixed model, $1,200/mo overhead (conservative planning scenario)",
    rows,
    claim50: {
      claim: "50 deliveries/day yields $6,500/month",
      operatingProfitCents: s50.monthly.operatingProfitCents,
      founderDrivingCents: s50.monthly.founderDrivingCents,
      legacyFounderTotalIncomeCents: s50.monthly.founderTotalIncomeCents,
      founderEconomicIncomeCents: fe50.metrics.founderEconomicIncomeCents,
      explanation: `At 50/day operating profit is ${usd(s50.monthly.operatingProfitCents)}, not $6,500. The $6,500 figure is the legacy "founder total income" `
        + `= founder driving pay ${usd(s50.monthly.founderDrivingCents)} + all operating profit, which ignores founder vehicle costs, reserves and tax. `
        + `Under the B32 definition founder economic income is ${usd(fe50.metrics.founderEconomicIncomeCents)}.`,
      holds: s50.monthly.operatingProfitCents >= 650000,
    },
  };
}

const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ------------------------------------------------------------------------------------------------ sensitivity & stress
export const SENSITIVITY_AXES = {
  dailyDeliveries: [5, 10, 15, 20, 25, 30, 40, 45, 50, 60, 70, 100],
  merchants: [1, 3, 5, 7, 9, 10, 15, 20],
  operatingDays: [20, 22, 26, 30],
  density: [1, 2, 3, 4, 5], // orders per scheduled route (route density level)
} as const;

/** Zipf-distributed merchant volume shares (a realistic default: a few merchants dominate). */
export function merchantShares(n: number): number[] {
  const w = Array.from({ length: Math.max(1, n) }, (_, i) => 1 / (i + 1));
  const t = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / t);
}

export function densityConfig(base: ScenarioConfig, level: number): ScenarioConfig {
  return { ...base, scheduledRouteDensity: level, onDemandRouteDensity: Math.max(1, level / 2) };
}

export interface SensitivityCell { dailyDeliveries: number; merchants: number; operatingDays: number; density: number;
  operatingProfitCents: number; founderEconomicIncomeCents: number; topMerchantShare: number; deliveriesPerHour: number; courierNetHourlyCents: number }

export function sensitivity(base: ScenarioConfig, a: AssumptionSet, model: OperatingModelCode,
  axes: { dailyDeliveries?: readonly number[]; merchants?: readonly number[]; operatingDays?: readonly number[]; density?: readonly number[] } = {}): SensitivityCell[] {
  const out: SensitivityCell[] = [];
  for (const dd of axes.dailyDeliveries ?? SENSITIVITY_AXES.dailyDeliveries)
    for (const days of axes.operatingDays ?? [base.operatingDaysPerMonth])
      for (const dl of axes.density ?? [base.scheduledRouteDensity]) {
        const fe = founderEconomics({ ...densityConfig(base, dl), dailyDeliveries: dd, operatingDaysPerMonth: days }, a, model);
        for (const m of axes.merchants ?? [base.merchants])
          out.push({ dailyDeliveries: dd, merchants: m, operatingDays: days, density: dl, operatingProfitCents: fe.metrics.operatingProfitCents,
            founderEconomicIncomeCents: fe.metrics.founderEconomicIncomeCents, topMerchantShare: Math.round(merchantShares(m)[0]! * 1000) / 1000,
            deliveriesPerHour: fe.sim.courier.deliveriesPerHour, courierNetHourlyCents: fe.sim.courier.netHourlyCents });
      }
  return out;
}

export const STRESS_SCENARIOS: { code: string; label: string; apply: (c: ScenarioConfig) => ScenarioConfig; assumptions?: (a: AssumptionSet) => AssumptionSet }[] = [
  { code: "reduced_pricing", label: "Merchant price -15%", apply: (c) => ({ ...c, priceOverrideCents: 1399 }) },
  { code: "vehicle_costs", label: "Vehicle cost +30%", apply: (c) => ({ ...c, fuelCostMultiplier: c.fuelCostMultiplier * 1.3 }),
    assumptions: (a) => ({ ...a, lines: a.lines.map((l) => (l.basis === "founder_per_mile" ? { ...l, amountCents: Math.round(l.amountCents * 1.3) } : l)) }) },
  { code: "insurance", label: "Insurance +50%", apply: (c) => c,
    assumptions: (a) => ({ ...a, lines: a.lines.map((l) => (["commercial_insurance", "vehicle_insurance_allocation"].includes(l.category) ? { ...l, amountCents: Math.round(l.amountCents * 1.5) } : l)) }) },
  { code: "empty_miles", label: "Empty miles x2", apply: (c) => ({ ...c, repositioningMilesPerRoute: c.repositioningMilesPerRoute * 2 }) },
  { code: "failures", label: "Delivery failures 5%", apply: (c) => ({ ...c, failureRate: 0.05 }) },
  { code: "cancellations", label: "Merchant cancellations 8%", apply: (c) => ({ ...c, cancellationRate: 0.08 }) },
  { code: "payment_delays", label: "Payment delays (45-day receivables)", apply: (c) => ({ ...c, receivableDays: 45 }) },
  { code: "founder_absence", label: "Founder absent 5 days/month", apply: (c) => ({ ...c, operatingDaysPerMonth: c.mode === "founder_only" ? c.operatingDaysPerMonth - 5 : c.operatingDaysPerMonth, founderHoursPerDay: c.mode === "founder_only" ? c.founderHoursPerDay : Math.max(0, c.founderHoursPerDay - 1.5) }) },
  { code: "low_acceptance", label: "Courier acceptance 50%", apply: (c) => ({ ...c, courierAcceptanceRate: 0.5 }) },
  { code: "peak_demand", label: "Peak demand +40%", apply: (c) => ({ ...c, dailyDeliveries: Math.round(c.dailyDeliveries * 1.4) }) },
];

export function stressTest(base: ScenarioConfig, a: AssumptionSet, model: OperatingModelCode) {
  const ref = founderEconomics(base, a, model);
  return [{ code: "baseline", label: "Baseline", m: ref.metrics, unfulfilled: ref.sim.capacity.unfulfilledShare },
    ...STRESS_SCENARIOS.map((s) => {
      const fe = founderEconomics(s.apply(OPERATING_MODELS[model].apply(base)), s.assumptions ? s.assumptions(a) : a, model);
      return { code: s.code, label: s.label, m: fe.metrics, unfulfilled: fe.sim.capacity.unfulfilledShare };
    })].map((r) => ({ code: r.code, label: r.label, operatingProfitCents: r.m.operatingProfitCents, founderEconomicIncomeCents: r.m.founderEconomicIncomeCents,
      workingCapitalCents: r.m.workingCapitalCents, unfulfilledShare: r.unfulfilled,
      deltaOperatingProfitCents: r.m.operatingProfitCents - ref.metrics.operatingProfitCents }));
}

// ------------------------------------------------------------------------------------------------ calculators
export const INCOME_TARGETS_CENTS = [300000, 500000, 650000, 800000, 1000000] as const;

export function volumeFor(base: ScenarioConfig, a: AssumptionSet, model: OperatingModelCode, pred: (fe: FounderEconomics) => boolean, max = 400): number | null {
  for (let v = 1; v <= max; v += v < 20 ? 1 : v < 100 ? 5 : 10) if (pred(founderEconomics({ ...base, dailyDeliveries: v }, a, model))) return v;
  return null;
}

export function calculators(base: ScenarioConfig, a: AssumptionSet, model: OperatingModelCode) {
  const fe = founderEconomics(base, a, model);
  const be = volumeFor(base, a, model, (x) => x.metrics.operatingProfitCents >= 0);
  const incomes = INCOME_TARGETS_CENTS.map((t) => ({ targetCents: t, dailyDeliveries: volumeFor(base, a, model, (x) => x.metrics.founderEconomicIncomeCents >= t) }));
  const shares = merchantShares(base.merchants);
  const lossTop = founderEconomics({ ...base, dailyDeliveries: Math.round(base.dailyDeliveries * (1 - shares[0]!)) }, a, model);
  const monthlyBurn = Math.max(0, -fe.metrics.operatingProfitCents);
  const month1Need = monthlyBurn + fe.metrics.workingCapitalCents;
  const hoursPerDay = fe.sim.days.reduce((s, d) => s + d.courierMinutes, 0) / 60 / Math.max(fe.sim.days.length, 1);
  const ramp = Array.from({ length: 6 }, (_, i) => {
    const vol = Math.max(1, Math.round(base.dailyDeliveries * ((i + 1) / 6)));
    const x = founderEconomics({ ...base, dailyDeliveries: vol }, a, model);
    return { month: i + 1, dailyDeliveries: vol, routeContributionCents: x.metrics.routeContributionCents, operatingProfitCents: x.metrics.operatingProfitCents };
  });
  let cash = base.startingCashCents - fe.metrics.workingCapitalCents;
  const rampCash = ramp.map((r) => (cash += r.operatingProfitCents));
  return {
    breakEven: { dailyDeliveries: be, perMerchantDaily: be === null ? null : Math.round((be / Math.max(base.merchants, 1)) * 10) / 10 },
    minimumMerchantCommitment: incomes.map((i) => ({ ...i, perMerchantDaily: i.dailyDeliveries === null ? null : Math.ceil(i.dailyDeliveries / Math.max(base.merchants, 1)) })),
    founderIncome: { currentCents: fe.metrics.founderEconomicIncomeCents, hourlyCents: fe.metrics.effectiveFounderHourlyCents, targets: incomes },
    cashRunway: { startingCashCents: base.startingCashCents, month1RequirementCents: month1Need,
      runwayMonths: monthlyBurn > 0 ? Math.round(((base.startingCashCents - fe.metrics.workingCapitalCents) / monthlyBurn) * 10) / 10 : null,
      selfFunding: monthlyBurn === 0 && base.startingCashCents >= fe.metrics.workingCapitalCents },
    contributionForecast: ramp.map((r, i) => ({ ...r, cumulativeCashCents: rampCash[i]! })),
    merchantConcentration: { merchants: base.merchants, topShare: Math.round(shares[0]! * 1000) / 1000,
      top3Share: Math.round(shares.slice(0, 3).reduce((s, x) => s + x, 0) * 1000) / 1000,
      operatingProfitIfTopLostCents: lossTop.metrics.operatingProfitCents, risk: shares[0]! > 0.3 ? "high" : shares[0]! > 0.2 ? "medium" : "low" },
    requiredCapacity: { courierHoursPerDay: Math.round(hoursPerDay * 10) / 10, founderHoursPerDay: Math.round((fe.sim.founder.minutes / 60 / Math.max(fe.sim.days.length, 1)) * 10) / 10,
      couriersAt6hShifts: Math.ceil(Math.max(0, hoursPerDay - fe.sim.founder.minutes / 60 / Math.max(fe.sim.days.length, 1)) / 6),
      unfulfilledShare: fe.sim.capacity.unfulfilledShare },
    legacyBreakEven: breakEven({ ...OPERATING_MODELS[model].apply(base), fixedOverheadMonthlyCents: fixedOverheadCents(a) }),
  };
}

export function compareModels(base: ScenarioConfig, a: AssumptionSet) {
  return (Object.keys(OPERATING_MODELS) as OperatingModelCode[]).map((code) => {
    const fe = founderEconomics(base, a, code);
    return { model: code, label: OPERATING_MODELS[code].label, metrics: fe.metrics, unfulfilledShare: fe.sim.capacity.unfulfilledShare,
      deliveriesPerHour: fe.sim.courier.deliveriesPerHour, courierNetHourlyCents: fe.sim.courier.netHourlyCents,
      breakEvenDaily: volumeFor(base, a, code, (x) => x.metrics.operatingProfitCents >= 0) };
  });
}

export function densityBenchmark(base: ScenarioConfig, density: NonNullable<ScenarioConfig["density"]>) {
  const before = simulate(base), after = simulate({ ...base, density });
  const pick = (r: SimulationResult) => ({
    operatingProfitCents: r.monthly.operatingProfitCents, routeContributionCents: r.monthly.routeContributionCents,
    deliveriesPerHour: r.courier.deliveriesPerHour, deadheadRatio: r.courier.deadheadRatio, courierNetHourlyCents: r.courier.netHourlyCents,
    routes: r.days.reduce((s, d) => s + d.routes, 0), delivered: r.days.reduce((s, d) => s + d.delivered, 0),
    negativeRoutesAfterFailures: r.days.reduce((s, d) => s + d.negativeContributionRoutes, 0), decisions: r.decisions,
    minPayOverFloorCents: r.minPayOverFloorCents, unfulfilledShare: r.capacity.unfulfilledShare,
  });
  return { seed: base.seed, before: pick(before), after: pick(after) };
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]!);
  const esc = (v: unknown) => { const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
}

export { solveDailyVolume };

// ------------------------------------------------------------------------------------------------ B63 scenario grid & bridge
/** Mandated volumes (deliveries/day) for the founder scenario comparison. */
export const SCENARIO_VOLUMES = [5, 10, 15, 20, 25, 30, 40, 45, 50, 60, 70, 100] as const;

export interface GridRow {
  daily: number; model: OperatingModelCode; revenueCents: number; routeContributionCents: number; operatingProfitCents: number;
  founderEconomicIncomeCents: number; founderWorkingHours: number; effectiveFounderHourlyCents: number | null; workingCapitalCents: number;
  unfulfilledShare: number; contributionPerDeliveryCents: number; fixedCostPerDeliveryCents: number; breakEvenPriceCents: number | null;
  avgPriceCents: number; meetsTarget: Record<number, boolean>;
}

/** Every volume × operating model under one assumption set. Unserved demand is reported, never silently dropped. */
export function scenarioGrid(base: ScenarioConfig, a: AssumptionSet, volumes: readonly number[] = SCENARIO_VOLUMES): GridRow[] {
  const rows: GridRow[] = [];
  for (const daily of volumes) for (const model of Object.keys(OPERATING_MODELS) as OperatingModelCode[]) {
    const fe = founderEconomics({ ...base, dailyDeliveries: daily }, a, model);
    const m = fe.metrics, delivered = fe.sim.days.reduce((s, d) => s + d.delivered, 0);
    const avgPrice = delivered ? Math.round(m.grossDeliveryRevenueCents / delivered) : 0;
    rows.push({
      daily, model, revenueCents: m.grossDeliveryRevenueCents, routeContributionCents: m.routeContributionCents, operatingProfitCents: m.operatingProfitCents,
      founderEconomicIncomeCents: m.founderEconomicIncomeCents, founderWorkingHours: m.founderWorkingHours, effectiveFounderHourlyCents: m.effectiveFounderHourlyCents,
      workingCapitalCents: m.workingCapitalCents, unfulfilledShare: fe.sim.capacity.unfulfilledShare,
      contributionPerDeliveryCents: delivered ? Math.round(m.routeContributionCents / delivered) : 0,
      // contribution each delivery must earn to cover fixed overhead at this volume
      fixedCostPerDeliveryCents: delivered ? Math.ceil(m.fixedOverheadCents / delivered) : 0,
      // average price at which operating profit is zero, all else equal (price changes do not move courier pay floors)
      breakEvenPriceCents: delivered ? Math.max(0, avgPrice - Math.floor(m.operatingProfitCents / delivered)) : null,
      avgPriceCents: avgPrice,
      meetsTarget: Object.fromEntries(INCOME_TARGETS_CENTS.map((t) => [t, m.founderEconomicIncomeCents >= t])),
    });
  }
  return rows;
}

/** Per model and income target: the smallest volume that reaches it, and what that volume requires. */
export function targetRequirements(base: ScenarioConfig, a: AssumptionSet) {
  const perMerchant = base.dailyDeliveries / Math.max(base.merchants, 1);
  return (Object.keys(OPERATING_MODELS) as OperatingModelCode[]).map((model) => ({
    model,
    breakEvenDaily: volumeFor(base, a, model, (x) => x.metrics.operatingProfitCents >= 0),
    targets: INCOME_TARGETS_CENTS.map((t) => {
      const daily = volumeFor(base, a, model, (x) => x.metrics.founderEconomicIncomeCents >= t);
      if (daily === null) return { targetCents: t, daily: null, reachable: false as const };
      const fe = founderEconomics({ ...base, dailyDeliveries: daily }, a, model);
      const days = Math.max(fe.sim.days.length, 1);
      return {
        targetCents: t, daily, reachable: true as const,
        merchantsNeeded: Math.ceil(daily / perMerchant), ordersPerMerchantPerDayAssumed: Math.round(perMerchant * 10) / 10,
        monthlyCommittedDeliveries: daily * days,
        founderHoursPerMonth: fe.metrics.founderWorkingHours,
        courierHoursPerDay: Math.round((fe.sim.days.reduce((s, d) => s + d.courierMinutes, 0) / 60 / days) * 10) / 10,
        workingCapitalCents: fe.metrics.workingCapitalCents, operatingProfitCents: fe.metrics.operatingProfitCents,
        unfulfilledShare: fe.sim.capacity.unfulfilledShare,
      };
    }),
  }));
}

/**
 * Bridge from the legacy "founder total income" (driving pay + all operating profit, $1,200 overhead; the basis of the
 * historical "$6,500 at 50/day" estimate) to B32 founder economic income for model B. Every step is a named quantity;
 * the residual must be zero (asserted in unit tests).
 */
export function calculationBridge(base: ScenarioConfig, a: AssumptionSet, daily: number) {
  const legacy = simulate({ ...base, dailyDeliveries: daily, fixedOverheadMonthlyCents: 120000 });
  const fe = founderEconomics({ ...base, dailyDeliveries: daily }, a, "B");
  const m = fe.metrics, s = fe.sim.monthly, delivered = fe.sim.days.reduce((x, d) => x + d.delivered, 0);
  const legacyTotal = legacy.monthly.founderDrivingCents + legacy.monthly.operatingProfitCents;
  const wcCost = m.fixedOverheadCents - fixedOverheadCents(a);
  const tax = m.operatingProfitCents > 0 ? Math.round((m.operatingProfitCents * a.taxSetAsideBps) / 10000) : 0;
  const reserveBuild = Math.round(m.requiredReservesCents / Math.max(a.reserveBuildMonths, 1));
  const steps = [
    { step: "Legacy founder total income (driving pay + operating profit, $1,200 overhead)", cents: legacyTotal },
    { step: "Overhead and model configuration difference vs legacy", cents: (s.founderDrivingCents + s.operatingProfitCents) - legacyTotal },
    { step: "Per-order direct expenses not in the legacy model", cents: -(perOrder(a) * delivered) },
    { step: "Cost of financing receivables (working capital)", cents: -wcCost },
    { step: "Founder-borne vehicle expenses (fuel, wear, insurance rider)", cents: -m.founderVehicleExpensesCents },
    { step: `Tax set-aside (${a.taxSetAsideBps / 100}% of positive operating profit)`, cents: -tax },
    { step: `Operating reserve build (${a.reserveMonthsOfFixedOverhead} months of overhead + 2% revenue over ${a.reserveBuildMonths} months)`, cents: -reserveBuild },
    { step: "Distribution cannot be negative (floor at zero)", cents: m.distributableCashCents - Math.max(-Infinity, m.operatingProfitCents - tax - reserveBuild) },
  ];
  const total = steps.reduce((x, r) => x + r.cents, 0);
  return { daily, assumptions: a.version, steps, founderEconomicIncomeCents: m.founderEconomicIncomeCents, residualCents: m.founderEconomicIncomeCents - total };
}
