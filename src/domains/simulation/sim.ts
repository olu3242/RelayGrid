import { courierFloorPay, courierFormulaPay, minContribution, quoteOrder, variableCosts } from "../pricing/engine";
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
  /** founder_only: founder drives every route; mixed: founder fills courier declines; founder_first (B76): founder takes routes
   *  while their weekly driving hours last, couriers cover the rest. */
  mode: "founder_only" | "mixed" | "founder_first";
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
  /** B24 route-density policy. Undefined = the historical baseline model (numbers unchanged). */
  density?: DensityOptions;
  /** Keep a per-route log (drill-down). Off by default to keep sweeps cheap. */
  collectRoutes?: boolean;
}

export interface DensityOptions {
  zones: number; // service zones (Downtown, Medical Center, Airport, Stone Oak, NW, South, ...)
  clustering: boolean; // group by zone (scheduled) and zone+hour slot (on-demand)
  maxOrdersPerRoute: number; // scheduled consolidation cap
  maxOnDemandPerRoute: number; // on-demand SLA cap
  sameZoneSharedMileFactor: number; // incremental miles per extra same-zone order (share of avg)
  backhaul: boolean; // chain routes in the same/adjacent zone: reduced repositioning
  backhaulRepositionFactor: number;
  merchantWaitCharge: boolean; // bill waiting beyond included minutes (courier already paid per minute)
  economicGate: "off" | "reject" | "defer_consolidate"; // pre-dispatch revalidation
  allowReprice: boolean; // on-demand singles may be repriced at quote time up to repriceCapBps
  repriceCapBps: number;
}

export const DENSITY_POLICY_V1: DensityOptions = {
  zones: 6, clustering: true, maxOrdersPerRoute: 6, maxOnDemandPerRoute: 3, sameZoneSharedMileFactor: 0.4, backhaul: true,
  backhaulRepositionFactor: 0.35, merchantWaitCharge: true, economicGate: "defer_consolidate", allowReprice: true, repriceCapBps: 15000,
};

export interface RouteLog {
  day: number; orders: number; zone: number | null; onDemand: boolean; loadedMiles: number; repositionMiles: number; minutes: number;
  payCents: number; floorPayCents: number; revenueCents: number; variableCents: number; contributionCents: number;
  decision: "approved" | "repriced" | "deferred" | "rejected"; founder: boolean; unfulfilled: boolean;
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
  founderMiles: number; founderMinutes: number; waitChargeCents: number;
  approvedRoutes: number; repricedRoutes: number; deferredOrders: number; rejectedOrders: number; minPayOverFloorCents: number;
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
  routes: RouteLog[];
  decisions: { approvedRoutes: number; repricedRoutes: number; deferredOrders: number; rejectedOrders: number };
  founder: { miles: number; minutes: number };
  /** Lowest (courier pay - floor pay) over all routes; never negative. */
  minPayOverFloorCents: number;
  labels: Record<string, "simulated" | "assumption" | "computed">;
  assumptions: Record<string, number | string | boolean | null | undefined>;
}

export function simulate(cfg: ScenarioConfig): SimulationResult {
  const pricing = cfg.pricing ?? PILOT_PRICING, comp = cfg.compensation ?? PILOT_COMPENSATION;
  const p = pricing.params, c = comp.params;
  const rand = rng(cfg.seed);
  const vcost = Math.round(cfg.vehicleCostCentsPerMile * cfg.fuelCostMultiplier);
  const days: DayResult[] = [];
  const routeLog: RouteLog[] = [];
  let carry: number[] = []; // orders deferred for consolidation into the next day (zones)
  for (let d = 0; d < cfg.operatingDaysPerMonth; d++) {
    // demand ~ N(mean, sqrt(mean)) via Box-Muller, clamped
    const u1 = Math.max(rand(), 1e-9), u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const orders = Math.max(0, Math.round(cfg.dailyDeliveries + z * Math.sqrt(cfg.dailyDeliveries)));
    let cancelled = 0;
    for (let i = 0; i < orders; i++) if (rand() < cfg.cancellationRate) cancelled++;
    const active = orders - cancelled;
    const scheduled = Math.round(active * cfg.scheduledShare);
    type Group = { k: number; shared: number; reposition: number; zone: number | null; onDemand: boolean; carried: number };
    const groups: Group[] = [];
    const dn = cfg.density;
    if (!dn || !dn.clustering) {
      const pack = (n: number, density: number, onDemand: boolean) => { let left = n; while (left > 0) { const k = Math.max(1, Math.min(left, Math.round(density))); groups.push({ k, shared: cfg.batchSharedMileFactor, reposition: cfg.repositioningMilesPerRoute, zone: null, onDemand, carried: 0 }); left -= k; } };
      pack(scheduled + carry.length, cfg.scheduledRouteDensity, false);
      pack(active - scheduled, Math.max(1, cfg.onDemandRouteDensity), true);
      if (groups.length && carry.length) groups[0]!.carried = Math.min(groups[0]!.k, carry.length);
    } else {
      // independent PRNG for geography so the event stream stays comparable across policies
      const zr = rng((cfg.seed * 31 + d * 7 + 11) >>> 0);
      const zipf = () => { const w = Array.from({ length: dn.zones }, (_, i) => 1 / (i + 1)); let x = zr() * w.reduce((a, b) => a + b, 0); for (let i = 0; i < w.length; i++) { x -= w[i]!; if (x <= 0) return i; } return dn.zones - 1; };
      const byKey = new Map<string, { zone: number; onDemand: boolean; n: number; carried: number }>();
      const add = (zone: number, onDemand: boolean, slot: number, carried: boolean) => {
        const key = onDemand ? `od:${zone}:${slot}` : `s:${zone}`;
        const g = byKey.get(key) ?? { zone, onDemand, n: 0, carried: 0 };
        g.n++; if (carried) g.carried++; byKey.set(key, g);
      };
      for (const z of carry) add(z, false, 0, true);
      for (let i = 0; i < scheduled; i++) add(zipf(), false, 0, false);
      for (let i = 0; i < active - scheduled; i++) add(zipf(), true, Math.floor(zr() * 10), false);
      for (const g of [...byKey.values()].sort((a, b) => a.zone - b.zone || Number(a.onDemand) - Number(b.onDemand))) {
        const cap = g.onDemand ? dn.maxOnDemandPerRoute : dn.maxOrdersPerRoute;
        let left = g.n, carried = g.carried;
        while (left > 0) { const k = Math.min(left, cap); const c = Math.min(carried, k); groups.push({ k, shared: dn.sameZoneSharedMileFactor, reposition: cfg.repositioningMilesPerRoute, zone: g.zone, onDemand: g.onDemand, carried: c }); left -= k; carried -= c; }
      }
      if (dn.backhaul) for (let i = 1; i < groups.length; i++) {
        if (Math.abs((groups[i]!.zone ?? 0) - (groups[i - 1]!.zone ?? 0)) <= 1) groups[i]!.reposition = cfg.repositioningMilesPerRoute * dn.backhaulRepositionFactor;
      }
    }
    carry = [];
    const day: DayResult = { day: d + 1, orders, delivered: 0, failed: 0, cancelled, unfulfilled: 0, routes: 0, founderRoutes: 0, revenueCents: 0,
      courierCompCents: 0, founderDrivingCents: 0, variableCostsCents: 0, contributionCents: 0, miles: 0, deadheadMiles: 0, courierMinutes: 0,
      negativeContributionRoutes: 0, lateRiskStops: 0, founderMiles: 0, founderMinutes: 0, waitChargeCents: 0,
      approvedRoutes: 0, repricedRoutes: 0, deferredOrders: 0, rejectedOrders: 0, minPayOverFloorCents: Number.MAX_SAFE_INTEGER };
    let founderMinutesLeft = cfg.founderHoursPerDay * 60;
    for (const g of groups) {
      const k = g.k;
      const loaded = cfg.avgLoadedMilesPerOrder * (1 + (k - 1) * g.shared);
      const reposition = g.reposition;
      const delay = rand() < cfg.merchantDelayProbability ? cfg.merchantDelayMinutes : 0;
      const minutes = Math.ceil(((loaded + reposition) / p.avg_speed_mph) * 60 + 2 * k * p.service_minutes_per_stop + delay);
      const total = loaded + reposition;
      const floor = courierFloorPay(total, minutes, vcost, c);
      const pay = Math.max(courierFormulaPay(total, minutes, Math.max(0, 2 * k - 2), c), floor);
      let perOrderPrice = cfg.priceOverrideCents ?? quoteOrder({ loadedMiles: cfg.avgLoadedMilesPerOrder, extraStops: 0, packageCount: 1,
        serviceLevel: k > 1 ? "scheduled" : "standard", distanceSource: "simulated" }, pricing, comp).price_cents;
      const waitCharge = dn?.merchantWaitCharge ? Math.max(0, delay - p.included_wait_minutes) * p.wait_cents_per_minute : 0;
      // B24 pre-dispatch revalidation (expected economics, before failures)
      let decision: RouteLog["decision"] = "approved";
      if (dn && dn.economicGate !== "off") {
        const expected = (price: number) => price * k + waitCharge - pay - variableCosts(price, p).total * k;
        if (expected(perOrderPrice) < minContribution(perOrderPrice * k, c)) {
          let repriced = false;
          if (dn.allowReprice && g.onDemand) {
            const cap = Math.floor((perOrderPrice * dn.repriceCapBps) / 10000);
            for (let price = perOrderPrice + 25; price <= cap; price += 25) {
              if (expected(price) >= minContribution(price * k, c)) { perOrderPrice = price; repriced = true; break; }
            }
          }
          if (repriced) decision = "repriced";
          else if (dn.economicGate === "defer_consolidate" && g.carried < k && d + 1 < cfg.operatingDaysPerMonth) decision = "deferred";
          else decision = "rejected";
        }
      }
      const log = (extra: Partial<RouteLog>) => { if (cfg.collectRoutes) routeLog.push({ day: d + 1, orders: k, zone: g.zone, onDemand: g.onDemand, loadedMiles: Math.round(loaded * 100) / 100,
        repositionMiles: Math.round(reposition * 100) / 100, minutes, payCents: pay, floorPayCents: floor, revenueCents: 0, variableCents: 0, contributionCents: 0,
        decision, founder: false, unfulfilled: false, ...extra }); };
      if (decision === "deferred") { for (let i = 0; i < k - g.carried; i++) carry.push(g.zone ?? 0); day.deferredOrders += k - g.carried; day.rejectedOrders += g.carried; log({}); continue; }
      if (decision === "rejected") { day.rejectedOrders += k; log({}); continue; }
      const founderTakes = founderMinutesLeft >= minutes && (cfg.mode === "founder_only" || cfg.mode === "founder_first" || rand() >= cfg.courierAcceptanceRate);
      const accepted = founderTakes || (cfg.mode !== "founder_only" && (rand() < cfg.courierAcceptanceRate || rand() < cfg.courierAcceptanceRate));
      if (!accepted) { day.unfulfilled += k; log({ unfulfilled: true }); continue; }
      if (founderTakes) { founderMinutesLeft -= minutes; day.founderRoutes++; day.founderDrivingCents += pay; day.founderMiles += total; day.founderMinutes += minutes; }
      if (decision === "approved") day.approvedRoutes++; else day.repricedRoutes++;
      day.minPayOverFloorCents = Math.min(day.minPayOverFloorCents, pay - floor);
      let failed = 0;
      for (let i = 0; i < k; i++) if (rand() < cfg.failureRate) failed++;
      const revenue = perOrderPrice * (k - failed) + waitCharge;
      const variable = variableCosts(perOrderPrice, p).total * k;
      const contribution = revenue - pay - variable;
      if (contribution < 0) day.negativeContributionRoutes++;
      if (delay > 0) day.lateRiskStops += k;
      log({ revenueCents: revenue, variableCents: variable, contributionCents: contribution, founder: founderTakes });
      Object.assign(day, {
        routes: day.routes + 1, delivered: day.delivered + k - failed, failed: day.failed + failed, revenueCents: day.revenueCents + revenue,
        courierCompCents: day.courierCompCents + pay, variableCostsCents: day.variableCostsCents + variable, contributionCents: day.contributionCents + contribution,
        miles: day.miles + total, deadheadMiles: day.deadheadMiles + reposition, courierMinutes: day.courierMinutes + minutes, waitChargeCents: day.waitChargeCents + waitCharge,
      });
    }
    if (day.minPayOverFloorCents === Number.MAX_SAFE_INTEGER) day.minPayOverFloorCents = 0;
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
    routes: routeLog,
    decisions: { approvedRoutes: sum((x) => x.approvedRoutes), repricedRoutes: sum((x) => x.repricedRoutes), deferredOrders: sum((x) => x.deferredOrders), rejectedOrders: sum((x) => x.rejectedOrders) },
    founder: { miles: Math.round(sum((x) => x.founderMiles) * 100) / 100, minutes: sum((x) => x.founderMinutes) },
    minPayOverFloorCents: days.length ? Math.min(...days.map((x) => x.minPayOverFloorCents)) : 0,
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
