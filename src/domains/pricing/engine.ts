import { applyBps, ceilCents, roundCents, type Cents } from "@/lib/money";
import type { CourierCompensationParams, MerchantPricingParams, Policy } from "./policy";
import type { DistanceSource } from "../geo";

export type ServiceLevel = "standard" | "scheduled" | "express";

export interface QuoteInput {
  loadedMiles: number; // pickup -> drop-off (+ extra stops) road miles
  extraStops: number;
  packageCount: number;
  weightGrams?: number | null;
  serviceLevel: ServiceLevel;
  expectedWaitMinutes?: number;
  /** Expected unpaid-by-merchant repositioning before pickup (pilot assumption, labelled). */
  expectedRepositioningMiles?: number;
  /** Courier-specific variable cost; defaults to policy. */
  vehicleCostCentsPerMile?: number;
  /** Orders expected to share this route (density); 1 = standalone. */
  batchSize?: number;
  distanceSource: DistanceSource;
  /** B128: what the chosen delivery time does to the price, decided by the database (time_price). */
  time?: { label: string; bps: number };
}

export interface Line { code: string; label: string; cents: Cents }

export interface Quote {
  pricing_version: string;
  compensation_version: string;
  price_cents: Cents;
  courier_pay_cents: Cents;
  variable_costs_cents: Cents;
  contribution_cents: Cents;
  min_contribution_cents: Cents;
  economically_viable: boolean;
  reasons: string[];
  distance_source: DistanceSource;
  inputs: QuoteInput;
  breakdown: { price: Line[]; courier: Line[]; variable: Line[]; metrics: Record<string, number | string | boolean> };
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function routeMinutes(loadedMiles: number, repositioningMiles: number, stops: number, waitMinutes: number, p: MerchantPricingParams) {
  return Math.ceil(((loadedMiles + repositioningMiles) / p.avg_speed_mph) * 60 + stops * p.service_minutes_per_stop + waitMinutes);
}

/**
 * B74: miles of the drive back to base charged to a route under the policy (null = position unknown -> the cap).
 * 0 when the policy has no working-hour floor (v1/v2 measured the return but never charged it).
 */
export function attributableReturnMiles(returnMiles: number | null, c: CourierCompensationParams): number {
  if (c.min_est_net_working_hourly_cents === undefined) return 0;
  const cap = c.max_attributable_return_miles ?? 0;
  return r2(Math.min(returnMiles ?? cap, cap) * (c.attributable_return_bps ?? 10000) / 10000);
}

/**
 * Minimum courier pay that satisfies every floor for the given work (tips never count).
 * `ret` adds the B74 working-hour floor: attributable return miles and its drive minutes are charged to the work.
 */
export function courierFloorPay(totalMiles: number, minutes: number, vehicleCost: number, c: CourierCompensationParams,
                                ret?: { miles: number; minutes: number }): Cents {
  const perMile = ceilCents(totalMiles * c.min_cents_per_total_mile);
  const netHourly = ceilCents((c.min_est_net_hourly_cents * minutes) / 60 + totalMiles * vehicleCost) + 1; // +1 guards integer truncation
  const working = c.min_est_net_working_hourly_cents !== undefined && ret
    ? ceilCents((c.min_est_net_working_hourly_cents * (minutes + ret.minutes)) / 60 + (totalMiles + ret.miles) * vehicleCost) + 1
    : 0;
  return Math.max(c.min_guaranteed_cents, perMile, netHourly, working);
}

export function courierFormulaPay(totalMiles: number, minutes: number, extraStops: number, c: CourierCompensationParams): Cents {
  return roundCents(c.base_cents + c.per_total_mile_cents * totalMiles + c.per_minute_cents * minutes + c.per_extra_stop_cents * extraStops);
}

export function minContribution(revenue: Cents, c: CourierCompensationParams): Cents {
  return Math.max(c.min_platform_contribution_cents, Math.trunc((revenue * c.min_platform_contribution_bps) / 10000));
}

export function variableCosts(price: Cents, p: MerchantPricingParams): { total: Cents; lines: Line[] } {
  const lines: Line[] = [
    { code: "processing", label: "Payment processing", cents: applyBps(price, p.processing_fee_bps) + p.processing_fee_fixed_cents },
    { code: "insurance", label: "Insurance allocation", cents: p.insurance_cents_per_order },
    { code: "exception_reserve", label: "Expected exception cost", cents: applyBps(price, p.exception_reserve_bps) },
  ];
  return { total: lines.reduce((s, l) => s + l.cents, 0), lines };
}

export function quoteOrder(input: QuoteInput, pricing: Policy<MerchantPricingParams>, comp: Policy<CourierCompensationParams>): Quote {
  const p = pricing.params, c = comp.params;
  const loaded = r2(input.loadedMiles);
  const wait = input.expectedWaitMinutes ?? 0;
  const batch = Math.max(1, Math.floor(input.batchSize ?? 1));
  const reposition = r2((input.expectedRepositioningMiles ?? 2) / batch);
  const stops = 2 + input.extraStops;

  const totalMiles = r2(loaded + reposition);
  const minutes = routeMinutes(loaded, reposition, stops, wait, p);
  const vcost = input.vehicleCostCentsPerMile ?? c.default_vehicle_cost_cents_per_mile;
  const formula = courierFormulaPay(totalMiles, minutes, input.extraStops, c);
  // B74: conservative return bound (dropoff->base <= dropoff->pickup + pickup->base), shared across the batch like repositioning
  const retMiles = c.min_est_net_working_hourly_cents === undefined ? 0
    : r2(attributableReturnMiles(loaded + (input.expectedRepositioningMiles ?? 2), c) / batch);
  const retMinutes = Math.ceil((retMiles / p.avg_speed_mph) * 60);
  const floor = courierFloorPay(totalMiles, minutes, vcost, c, { miles: retMiles, minutes: retMinutes });
  const pay = Math.max(formula, floor);
  const courier: Line[] = [{ code: "formula", label: "Compensation formula", cents: formula }];
  if (floor > formula) courier.push({ code: "floor_topup", label: "Courier floor top-up", cents: floor - formula });

  const price: Line[] = [
    { code: "base", label: "Base delivery", cents: p.base_cents },
    { code: "distance", label: `Distance (${loaded} mi)`, cents: roundCents(p.per_loaded_mile_cents * loaded) },
  ];
  if (input.extraStops > 0) price.push({ code: "stops", label: `${input.extraStops} additional stop(s)`, cents: input.extraStops * p.per_extra_stop_cents });
  if (input.packageCount > 1) price.push({ code: "packages", label: `${input.packageCount - 1} additional package(s)`, cents: (input.packageCount - 1) * p.per_extra_package_cents });
  if ((input.weightGrams ?? 0) > p.heavy_threshold_grams) price.push({ code: "heavy", label: "Heavy package", cents: p.heavy_surcharge_cents });
  if (wait > p.included_wait_minutes) price.push({ code: "wait", label: `Expected wait (${wait - p.included_wait_minutes} min)`, cents: (wait - p.included_wait_minutes) * p.wait_cents_per_minute });
  let subtotal = price.reduce((s, l) => s + l.cents, 0);
  if (input.serviceLevel === "express") {
    const uplift = applyBps(subtotal, p.express_multiplier_bps) - subtotal;
    price.push({ code: "express", label: "Express service", cents: uplift });
    subtotal += uplift;
  } else if (input.serviceLevel === "scheduled" && p.scheduled_discount_bps > 0) {
    const d = -applyBps(subtotal, p.scheduled_discount_bps);
    price.push({ code: "scheduled", label: "Scheduled-window discount", cents: d });
    subtotal += d;
  }
  // B128: the time. A surcharge applies in full; a discount only as far as the order, sent out alone, still earns the minimum.
  if (input.time && input.time.bps !== 0) {
    const bare = subtotal, full = applyBps(bare, 10000 + input.time.bps) - bare;
    const earns = (price: Cents) => price >= p.minimum_price_cents && price - pay - variableCosts(price, p).total >= minContribution(price, c);
    let change = full;
    while (change < 0 && !earns(bare + change)) change = Math.min(0, change + 5);
    if (change !== 0) { price.push({ code: "time", label: input.time.label, cents: change }); subtotal += change; }
  }
  if (subtotal < p.minimum_price_cents) {
    price.push({ code: "minimum", label: "Minimum charge adjustment", cents: p.minimum_price_cents - subtotal });
    subtotal = p.minimum_price_cents;
  }

  const variable = variableCosts(subtotal, p);
  const contribution = subtotal - pay - variable.total;
  const minC = minContribution(subtotal, c);
  const reasons: string[] = [];
  if (contribution < minC) reasons.push(`contribution ${contribution} cents below minimum ${minC}`);
  if (reposition > c.max_unpaid_repositioning_miles) reasons.push(`expected repositioning ${reposition} mi exceeds ${c.max_unpaid_repositioning_miles}`);
  if (wait > c.max_expected_wait_minutes) reasons.push(`expected wait ${wait} min exceeds ${c.max_expected_wait_minutes}`);

  return {
    pricing_version: pricing.version,
    compensation_version: comp.version,
    price_cents: subtotal,
    courier_pay_cents: pay,
    variable_costs_cents: variable.total,
    contribution_cents: contribution,
    min_contribution_cents: minC,
    economically_viable: reasons.length === 0,
    reasons,
    distance_source: input.distanceSource,
    inputs: input,
    breakdown: {
      price,
      courier,
      variable: variable.lines,
      metrics: {
        loaded_miles: loaded, repositioning_miles: reposition, total_miles: totalMiles, est_minutes: minutes, batch_size: batch,
        vehicle_cost_cents_per_mile: vcost, est_net_cents: pay - roundCents(totalMiles * vcost),
        est_net_hourly_cents: Math.trunc(((pay - roundCents(totalMiles * vcost)) * 60) / Math.max(minutes, 1)),
        attributable_return_miles: retMiles,
        est_net_working_hourly_cents: Math.trunc(((pay - roundCents(totalMiles * vcost) - roundCents(retMiles * vcost)) * 60) / Math.max(minutes + retMinutes, 1)),
        repositioning_is_assumption: input.expectedRepositioningMiles === undefined,
      },
    },
  };
}

export interface OfferMetricsInput {
  payCents: Cents;
  routeMiles: number;
  pickupMiles: number | null; // null = courier position unknown -> conservative assumption
  routeMinutes: number;
  revenueCents: Cents;
  variableCostsCents: Cents;
  vehicleCostCentsPerMile?: number | null;
  avgSpeedMph: number;
  parcels?: number; capacityParcels?: number; weightGrams?: number; maxWeightGrams?: number;
  /** B74: last stop -> courier base road miles (null/undefined = unknown -> policy cap). */
  returnMiles?: number | null;
  /** B74: pickups on the route (expected merchant waiting per pickup). */
  pickups?: number;
}

export interface OfferEvaluation { ok: boolean; reasons: string[]; metrics: Record<string, number | boolean> }

/** Mirrors app_private.offer_economics exactly (integer truncation included). */
export function evaluateOffer(i: OfferMetricsInput, c: CourierCompensationParams): OfferEvaluation {
  const known = i.pickupMiles !== null;
  const pickup = known ? i.pickupMiles! : c.max_unpaid_repositioning_miles;
  const total = i.routeMiles + pickup;
  const wait = (i.pickups ?? 1) * (c.expected_wait_minutes_per_pickup ?? 0);
  const minutes = i.routeMinutes + Math.ceil((pickup / i.avgSpeedMph) * 60) + wait;
  const vcost = i.vehicleCostCentsPerMile ?? c.default_vehicle_cost_cents_per_mile;
  const net = i.payCents - Math.round(total * vcost);
  const m = Math.max(minutes, 1);
  const netHourly = Math.trunc((net * 60) / m);
  const hasWorking = c.min_est_net_working_hourly_cents !== undefined;
  const ret = attributableReturnMiles(known && i.returnMiles != null ? i.returnMiles : null, c);
  const working = minutes + Math.ceil((ret / i.avgSpeedMph) * 60);
  const workingHourly = Math.trunc(((net - Math.round(ret * vcost)) * 60) / Math.max(working, 1));
  const contribution = i.revenueCents - i.payCents - i.variableCostsCents;
  const minC = minContribution(i.revenueCents, c);
  const reasons: string[] = [];
  if (i.payCents < c.min_guaranteed_cents) reasons.push(`guaranteed pay ${i.payCents} below minimum ${c.min_guaranteed_cents} cents`);
  if (i.payCents < ceilCents(total * c.min_cents_per_total_mile)) reasons.push(`pay ${i.payCents} cents for ${r2(total)} total miles is below ${c.min_cents_per_total_mile} cents per mile`);
  if (netHourly < c.min_est_net_hourly_cents) reasons.push(`estimated net ${netHourly} cents/hour below minimum ${c.min_est_net_hourly_cents}`);
  if (hasWorking && workingHourly < c.min_est_net_working_hourly_cents!) reasons.push(`estimated net ${workingHourly} cents per working hour (incl. ${ret} mi attributable return) below minimum ${c.min_est_net_working_hourly_cents}`);
  if (known && pickup > c.max_unpaid_repositioning_miles) reasons.push(`pickup repositioning ${r2(pickup)} miles exceeds ${c.max_unpaid_repositioning_miles}`);
  if (contribution < minC) reasons.push(`route contribution ${contribution} cents below minimum ${minC}`);
  if ((i.parcels ?? 0) > (i.capacityParcels ?? Infinity) || (i.weightGrams ?? 0) > (i.maxWeightGrams ?? Infinity)) reasons.push("route exceeds vehicle capacity");
  return {
    ok: reasons.length === 0,
    reasons,
    metrics: {
      total_miles: r2(total), pickup_miles: r2(pickup), pickup_position_known: known, est_minutes: minutes,
      est_net_cents: net, est_net_hourly_cents: netHourly, attributable_return_miles: ret, est_net_working_hourly_cents: workingHourly,
      merchant_wait_minutes: wait, est_gross_hourly_cents: Math.trunc((i.payCents * 60) / m),
      route_contribution_cents: contribution, min_contribution_cents: minC,
    },
  };
}

/** Smallest guaranteed pay that clears every courier floor for an offer (used by dispatch). */
export function minimumViableOfferPay(i: Omit<OfferMetricsInput, "payCents">, c: CourierCompensationParams): Cents {
  let lo = c.min_guaranteed_cents, hi = Math.max(lo, 200000);
  const courierOk = (pay: number) => evaluateOffer({ ...i, payCents: pay }, c).reasons.every((r) => r.startsWith("route contribution") || r.includes("capacity") || r.includes("repositioning"));
  if (!courierOk(hi)) return hi;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (courierOk(mid)) hi = mid; else lo = mid + 1; }
  return lo;
}

export interface RemediationOption { step: number; action: "batch" | "reschedule" | "reprice" | "alternate_capacity" | "decline_or_hold"; feasible: boolean; detail: string; quote?: Quote }

/**
 * Economic remediation ladder (B06): batching -> another window -> reprice -> alternate capacity -> decline/hold.
 * Courier protections are never reduced to manufacture profitability.
 */
export function remediationLadder(
  input: QuoteInput,
  pricing: Policy<MerchantPricingParams>,
  comp: Policy<CourierCompensationParams>,
  opts: { batchCandidates?: number; scheduledWindowBatch?: number; lowCostVehicleCentsPerMile?: number } = {},
): RemediationOption[] {
  const base = quoteOrder(input, pricing, comp);
  if (base.economically_viable) return [];
  const out: RemediationOption[] = [];
  const batch = opts.batchCandidates ?? 0;
  if (batch >= 2) {
    const q = quoteOrder({ ...input, batchSize: batch }, pricing, comp);
    out.push({ step: 1, action: "batch", feasible: q.economically_viable, detail: `batch with ${batch - 1} compatible order(s)`, quote: q });
  } else out.push({ step: 1, action: "batch", feasible: false, detail: "no compatible orders to batch" });
  const win = opts.scheduledWindowBatch ?? 0;
  if (win >= 2) {
    const q = quoteOrder({ ...input, serviceLevel: input.serviceLevel === "express" ? "standard" : "scheduled", batchSize: win }, pricing, comp);
    out.push({ step: 2, action: "reschedule", feasible: q.economically_viable, detail: `move to a scheduled window with ~${win} orders`, quote: q });
  } else out.push({ step: 2, action: "reschedule", feasible: false, detail: "no denser window available" });
  const p = pricing.params, c = comp.params;
  const fixed = base.courier_pay_cents + p.processing_fee_fixed_cents + p.insurance_cents_per_order;
  const pctCosts = (p.processing_fee_bps + p.exception_reserve_bps) / 10000;
  const required = Math.max(
    Math.ceil((fixed + c.min_platform_contribution_cents) / (1 - pctCosts)),
    Math.ceil(fixed / (1 - pctCosts - c.min_platform_contribution_bps / 10000)),
  ) + 1;
  out.push({ step: 3, action: "reprice", feasible: required <= base.price_cents * 2, detail: `price of at least ${required} cents restores minimum contribution (was ${base.price_cents})` });
  if (opts.lowCostVehicleCentsPerMile !== undefined) {
    const q = quoteOrder({ ...input, vehicleCostCentsPerMile: opts.lowCostVehicleCentsPerMile }, pricing, comp);
    out.push({ step: 4, action: "alternate_capacity", feasible: q.economically_viable, detail: `eligible lower-cost vehicle (${opts.lowCostVehicleCentsPerMile} c/mi)`, quote: q });
  } else out.push({ step: 4, action: "alternate_capacity", feasible: false, detail: "no alternate eligible capacity" });
  out.push({ step: 5, action: "decline_or_hold", feasible: true, detail: "hold the order for remediation or decline it" });
  return out;
}

export interface OfferRemediationStep { step: number; action: "consolidate" | "reschedule" | "reprice" | "hold_or_decline"; detail: string }

/**
 * B74: what to do when an offer or route fails its economics. Courier floors are never lowered and custody is never
 * abandoned; the order is: consolidate (add compatible orders) -> reschedule (denser window) -> reprice (merchant price,
 * human approval) -> hold/decline. Only the courier-floor reasons decide whether raising pay is still possible.
 */
export function offerRemediation(reasons: string[], opts: { compatibleOrders?: number; laterWindow?: boolean } = {}): OfferRemediationStep[] {
  if (reasons.length === 0) return [];
  const contribution = reasons.some((r) => r.includes("contribution"));
  const steps: OfferRemediationStep[] = [];
  steps.push({ step: 1, action: "consolidate", detail: (opts.compatibleOrders ?? 0) > 0
    ? `re-plan with ${opts.compatibleOrders} compatible ready order(s) to spread fixed courier cost` : "no compatible ready orders to consolidate now" });
  steps.push({ step: 2, action: "reschedule", detail: opts.laterWindow === false ? "no later window inside the order's time window"
    : "carry to the next replan window, where more orders are ready" });
  steps.push({ step: 3, action: "reprice", detail: contribution
    ? "merchant price change needed to restore contribution at floor-safe courier pay (requires human approval; never automatic)"
    : "courier pay is raised to the floor-safe minimum; no merchant price change needed" });
  steps.push({ step: 4, action: "hold_or_decline", detail: "hold for review or decline; courier pay is never reduced to make the route viable" });
  return steps;
}
