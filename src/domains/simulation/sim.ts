import { courierFloorPay, courierFormulaPay, quoteOrder, variableCosts } from "../pricing/engine";
import { PILOT_COMPENSATION, PILOT_PRICING, type CourierCompensationParams, type MerchantPricingParams, type Policy } from "../pricing/policy";

/**
 * B13 San Antonio pilot digital twin. Deterministic (seeded PRNG) so every scenario is reproducible.
 * Every output is SIMULATED from the ASSUMPTIONS listed in `assumptions`; nothing here is actual operating data.
 * Founder driving earnings are a business expense (inside courier compensation) and are reported separately from
 * operating profit, so founder income = driving earnings + owner-distribution capacity is never double-counted.
 */
export interface ScenarioConfig {
  seed: number;
  operatingDaysPerMonth: number;
  merchants: number;
  dailyDeliveries: number;
  mode: "founder_only" | "mixed";
  founderHoursPerDay: number;
  scheduledShare: number; // 0..1, rest on-demand
  scheduledRouteDensity: number; // orders per scheduled route
  onDemandRouteDensity: number; // orders per on-demand route (>= 1)
  avgLoadedMilesPerOrder: number;
  batchSharedMileFactor: number; // incremental miles per extra batched order as a share of avg (e.g. 0.55)
  repositioningMilesPerRoute: number;
  courierAcceptanceRate: number; // 0..1
  merchantDelayProbability: number;
  merchantDelayMinutes: number;
  failureRate: number;
  cancellationRate: number;
  priceOverrideCents?: number | null;
  fuelCostMultiplier: number; // scales vehicle cost per mile
  vehicleCostCentsPerMile: number;
  fixedOverheadMonthlyCents: number;
  startingCashCents: number;
  receivableDays: number;
  payableDays: number;
  founderIncomeTargetMonthlyCents: number;
  pricing?: Policy<MerchantPricingParams>;
  compensation?: Policy<CourierCompensationParams>;
}

export const DEFAULT_SCENARIO: ScenarioConfig = {
  seed: 42, operatingDaysPerMonth: 22, merchants: 8, dailyDeliveries: 45, mode: "mixed", founderHoursPerDay: 6,
  scheduledShare: 0.7, scheduledRouteDensity: 4, onDemandRouteDensity: 1.3, avgLoadedMilesPerOrder: 5,
  batchSharedMileFactor: 0.55, repositioningMilesPerRoute: 3, courierAcceptanceRate: 0.85, merchantDelayProbability: 0.1,
  merchantDelayMinutes: 8, failureRate: 0.015, cancellationRate: 0.02, priceOverrideCents: null, fuelCostMultiplier: 1,
  vehicleCostCentsPerMile: 32, fixedOverheadMonthlyCents: 120000, startingCashCents: 1000000, receivableDays: 14, payableDays: 7,
  founderIncomeTargetMonthlyCents: 650000,
};

/** mulberry32 — tiny deterministic PRNG. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DayResult {
  day: number; orders: number; delivered: number; failed: number; cancelled: number; unfulfilled: number; routes: number;
  founderRoutes: number; revenueCents: number; courierCompCents: number; founderDrivingCents: number; variableCostsCents: number;
  contributionCents: number; miles: number; deadheadMiles: number; courierMinutes: number; negativeContributionRoutes: number; lateRiskStops: number;
}

export interface SimulationResult {
  config: ScenarioConfig;
  days: DayResult[];
  monthly: {
    revenueCents: number; courierCompCents: number; founderDrivingCents: number; variableCostsCents: number; routeContributionCents: number;
    fixedOverheadCents: number; operatingProfitCents: number; ownerDistributionCapacityCents: number; founderTotalIncomeCents: number;
  };
  daily: { revenueCents: number; operatingProfitCents: number };
  weekly: { revenueCents: number; operatingProfitCents: number };
  courier: { grossHourlyCents: number; netHourlyCents: number; deliveriesPerHour: number; deadheadRatio: number; successRate: number; onTimeEstimate: number };
  cash: { runwayMonths: number | null; workingCapitalCents: number };
  capacity: { unfulfilledShare: number; shortage: boolean };
  labels: Record<string, "simulated" | "assumption" | "computed">;
  assumptions: Record<string, number | string | boolean | null | undefined>;
}

export function simulate(cfg: ScenarioConfig): SimulationResult {
  const pricing = cfg.pricing ?? PILOT_PRICING, comp = cfg.compensation ?? PILOT_COMPENSATION;
  const p = pricing.params, c = comp.params;
  const rand = rng(cfg.seed);
  const vcost = Math.round(cfg.vehicleCostCentsPerMile * cfg.fuelCostMultiplier);
  const days: DayResult[] = [];
  for (let d = 0; d < cfg.operatingDaysPerMonth; d++) {
    // demand ~ N(mean, sqrt(mean)) via Box-Muller, clamped
    const u1 = Math.max(rand(), 1e-9), u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const orders = Math.max(0, Math.round(cfg.dailyDeliveries + z * Math.sqrt(cfg.dailyDeliveries)));
    let cancelled = 0;
    for (let i = 0; i < orders; i++) if (rand() < cfg.cancellationRate) cancelled++;
    const active = orders - cancelled;
    const scheduled = Math.round(active * cfg.scheduledShare);
    const groups: number[] = [];
    const pack = (n: number, density: number) => { let left = n; while (left > 0) { const k = Math.max(1, Math.min(left, Math.round(density))); groups.push(k); left -= k; } };
    pack(scheduled, cfg.scheduledRouteDensity);
    pack(active - scheduled, Math.max(1, cfg.onDemandRouteDensity));
    const day: DayResult = { day: d + 1, orders, delivered: 0, failed: 0, cancelled, unfulfilled: 0, routes: 0, founderRoutes: 0, revenueCents: 0,
      courierCompCents: 0, founderDrivingCents: 0, variableCostsCents: 0, contributionCents: 0, miles: 0, deadheadMiles: 0, courierMinutes: 0,
      negativeContributionRoutes: 0, lateRiskStops: 0 };
    let founderMinutesLeft = cfg.founderHoursPerDay * 60;
    for (const k of groups) {
      const loaded = cfg.avgLoadedMilesPerOrder * (1 + (k - 1) * cfg.batchSharedMileFactor);
      const reposition = cfg.repositioningMilesPerRoute;
      const delay = rand() < cfg.merchantDelayProbability ? cfg.merchantDelayMinutes : 0;
      const minutes = Math.ceil(((loaded + reposition) / p.avg_speed_mph) * 60 + 2 * k * p.service_minutes_per_stop + delay);
      const total = loaded + reposition;
      const pay = Math.max(courierFormulaPay(total, minutes, Math.max(0, 2 * k - 2), c), courierFloorPay(total, minutes, vcost, c));
      const perOrderPrice = cfg.priceOverrideCents ?? quoteOrder({ loadedMiles: cfg.avgLoadedMilesPerOrder, extraStops: 0, packageCount: 1,
        serviceLevel: k > 1 ? "scheduled" : "standard", distanceSource: "simulated" }, pricing, comp).price_cents;
      const founderTakes = founderMinutesLeft >= minutes && (cfg.mode === "founder_only" || rand() >= cfg.courierAcceptanceRate);
      const accepted = founderTakes || (cfg.mode === "mixed" && (rand() < cfg.courierAcceptanceRate || rand() < cfg.courierAcceptanceRate));
      if (!accepted) { day.unfulfilled += k; continue; }
      if (founderTakes) { founderMinutesLeft -= minutes; day.founderRoutes++; day.founderDrivingCents += pay; }
      let failed = 0;
      for (let i = 0; i < k; i++) if (rand() < cfg.failureRate) failed++;
      const revenue = perOrderPrice * (k - failed);
      const variable = variableCosts(perOrderPrice, p).total * k;
      const contribution = revenue - pay - variable;
      if (contribution < 0) day.negativeContributionRoutes++;
      if (delay > 0) day.lateRiskStops += k;
      Object.assign(day, {
        routes: day.routes + 1, delivered: day.delivered + k - failed, failed: day.failed + failed, revenueCents: day.revenueCents + revenue,
        courierCompCents: day.courierCompCents + pay, variableCostsCents: day.variableCostsCents + variable, contributionCents: day.contributionCents + contribution,
        miles: day.miles + total, deadheadMiles: day.deadheadMiles + reposition, courierMinutes: day.courierMinutes + minutes,
      });
    }
    days.push(day);
  }
  const sum = (f: (x: DayResult) => number) => days.reduce((s, x) => s + f(x), 0);
  const revenue = sum((x) => x.revenueCents), courierComp = sum((x) => x.courierCompCents), founderDriving = sum((x) => x.founderDrivingCents);
  const variable = sum((x) => x.variableCostsCents), contribution = sum((x) => x.contributionCents);
  const operatingProfit = contribution - cfg.fixedOverheadMonthlyCents;
  const ownerDist = Math.max(0, operatingProfit);
  const minutes = sum((x) => x.courierMinutes), miles = sum((x) => x.miles), delivered = sum((x) => x.delivered), failed = sum((x) => x.failed);
  const hours = Math.max(minutes / 60, 1e-9);
  const n = Math.max(days.length, 1);
  const dailyRevenue = Math.round(revenue / n), dailyPayables = Math.round(courierComp / n);
  return {
    config: cfg, days,
    monthly: { revenueCents: revenue, courierCompCents: courierComp, founderDrivingCents: founderDriving, variableCostsCents: variable,
      routeContributionCents: contribution, fixedOverheadCents: cfg.fixedOverheadMonthlyCents, operatingProfitCents: operatingProfit,
      ownerDistributionCapacityCents: ownerDist, founderTotalIncomeCents: founderDriving + ownerDist },
    daily: { revenueCents: dailyRevenue, operatingProfitCents: Math.round(operatingProfit / n) },
    weekly: { revenueCents: dailyRevenue * 5, operatingProfitCents: Math.round((operatingProfit / n) * 5) },
    courier: { grossHourlyCents: Math.round(courierComp / hours), netHourlyCents: Math.round((courierComp - miles * vcost) / hours),
      deliveriesPerHour: Math.round((delivered / hours) * 100) / 100, deadheadRatio: miles ? Math.round((sum((x) => x.deadheadMiles) / miles) * 100) / 100 : 0,
      successRate: delivered + failed ? Math.round((delivered / (delivered + failed)) * 1000) / 1000 : 0,
      onTimeEstimate: Math.round((1 - cfg.merchantDelayProbability * 0.35) * 1000) / 1000 },
    cash: { runwayMonths: operatingProfit >= 0 ? null : Math.round((cfg.startingCashCents / -operatingProfit) * 10) / 10,
      workingCapitalCents: dailyRevenue * cfg.receivableDays - dailyPayables * cfg.payableDays },
    capacity: { unfulfilledShare: sum((x) => x.orders - x.cancelled) ? Math.round((sum((x) => x.unfulfilled) / sum((x) => x.orders - x.cancelled)) * 1000) / 1000 : 0,
      shortage: sum((x) => x.unfulfilled) > 0 },
    labels: { monthly: "simulated", courier: "simulated", cash: "simulated", onTimeEstimate: "assumption", assumptions: "assumption" },
    assumptions: { ...Object.fromEntries(Object.entries(cfg).filter(([k]) => !["pricing", "compensation"].includes(k))),
      pricing_version: pricing.version, compensation_version: comp.version },
  };
}

/** Smallest daily delivery volume meeting a predicate (monotone search over volume, same seed). */
export function solveDailyVolume(cfg: ScenarioConfig, pred: (r: SimulationResult) => boolean, max = 400): number | null {
  for (let v = 1; v <= max; v += v < 20 ? 1 : 5) if (pred(simulate({ ...cfg, dailyDeliveries: v }))) return v;
  return null;
}

export function breakEven(cfg: ScenarioConfig) {
  const breakEvenDaily = solveDailyVolume(cfg, (r) => r.monthly.operatingProfitCents >= 0);
  const incomeDaily = solveDailyVolume(cfg, (r) => r.monthly.founderTotalIncomeCents >= cfg.founderIncomeTargetMonthlyCents);
  const perMerchant = cfg.dailyDeliveries / Math.max(cfg.merchants, 1);
  return {
    breakEvenDailyDeliveries: breakEvenDaily,
    incomeTargetDailyDeliveries: incomeDaily,
    requiredMerchantsForIncome: incomeDaily === null ? null : Math.ceil(incomeDaily / Math.max(perMerchant, 0.1)),
    ordersPerMerchantAssumed: Math.round(perMerchant * 10) / 10,
  };
}

export const KPI_TARGETS = [
  { key: "anchor_merchants", label: "Active anchor merchants", min: 5, max: 10 },
  { key: "daily_deliveries", label: "Daily deliveries", min: 30, max: 60 },
  { key: "deliveries_per_hour", label: "Deliveries per courier hour", min: 3, max: 4 },
  { key: "courier_net_hourly", label: "Courier est. net hourly ($)", min: 20, max: 25 },
  { key: "on_time", label: "On-time delivery", min: 0.95 },
  { key: "success", label: "Successful delivery", min: 0.98 },
  { key: "deadhead", label: "Deadhead mileage", max: 0.2 },
  { key: "positive_routes", label: "Routes with positive contribution", min: 1 },
  { key: "founder_income", label: "Founder monthly income ($)", min: 5000, max: 8000 },
] as const;

export function assessTargets(r: SimulationResult) {
  const routes = r.days.reduce((s, d) => s + d.routes, 0), neg = r.days.reduce((s, d) => s + d.negativeContributionRoutes, 0);
  const values: Record<string, number> = {
    anchor_merchants: r.config.merchants, daily_deliveries: r.config.dailyDeliveries, deliveries_per_hour: r.courier.deliveriesPerHour,
    courier_net_hourly: r.courier.netHourlyCents / 100, on_time: r.courier.onTimeEstimate, success: r.courier.successRate,
    deadhead: r.courier.deadheadRatio, positive_routes: routes ? (routes - neg) / routes : 0, founder_income: r.monthly.founderTotalIncomeCents / 100,
  };
  const rows = KPI_TARGETS.map((t) => {
    const v = values[t.key]!;
    const min = "min" in t ? t.min : undefined, max = "max" in t ? t.max : undefined;
    // Ranges are targets: reaching the floor counts as met (exceeding courier/founder ranges is fine). Only deadhead is a cap.
    const capped = t.key === "deadhead";
    const met = (min === undefined || v >= min) && (!capped || max === undefined || v <= max);
    return { ...t, value: Math.round(v * 100) / 100, met };
  });
  return { rows, allMet: rows.every((x) => x.met), unmet: rows.filter((x) => !x.met).map((x) => x.key) };
}

export function sweep(base: ScenarioConfig, merchants = [1, 3, 5, 10, 25, 50], deliveries = [5, 10, 25, 50, 100, 250]) {
  return merchants.flatMap((m) => deliveries.map((d) => {
    const r = simulate({ ...base, merchants: m, dailyDeliveries: d });
    return { merchants: m, dailyDeliveries: d, monthlyOperatingProfitCents: r.monthly.operatingProfitCents,
      founderIncomeCents: r.monthly.founderTotalIncomeCents, courierNetHourlyCents: r.courier.netHourlyCents, unfulfilledShare: r.capacity.unfulfilledShare };
  }));
}
