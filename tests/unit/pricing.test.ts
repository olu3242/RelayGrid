import { describe, expect, it } from "vitest";
import { PILOT_COMPENSATION, PILOT_COMPENSATION_V2, PILOT_COMPENSATION_V3, PILOT_PRICING, ALLOCATION_HYPOTHESIS_70_18_12, MerchantPricingParams, CourierCompensationParams } from "@/domains/pricing/policy";
import { courierFloorPay, evaluateOffer, minimumViableOfferPay, quoteOrder, remediationLadder, type QuoteInput } from "@/domains/pricing/engine";

const c = PILOT_COMPENSATION.params;
const std: QuoteInput = { loadedMiles: 5, extraStops: 0, packageCount: 1, serviceLevel: "standard", distanceSource: "approximate" };

describe("policies", () => {
  it("seeded params validate", () => {
    expect(MerchantPricingParams.safeParse(PILOT_PRICING.params).success).toBe(true);
    expect(CourierCompensationParams.safeParse(PILOT_COMPENSATION.params).success).toBe(true);
  });
  it("70/18/12 is a non-binding hypothesis", () => {
    expect(ALLOCATION_HYPOTHESIS_70_18_12.binding).toBe(false);
    const a = ALLOCATION_HYPOTHESIS_70_18_12;
    expect(a.courier_bps + a.platform_bps + a.territory_operator_bps).toBe(10000);
  });
});

describe("quoteOrder", () => {
  const q = quoteOrder(std, PILOT_PRICING, PILOT_COMPENSATION);
  it("is integer cents throughout and itemized", () => {
    for (const v of [q.price_cents, q.courier_pay_cents, q.variable_costs_cents, q.contribution_cents]) expect(Number.isInteger(v)).toBe(true);
    expect(q.breakdown.price.reduce((s, l) => s + l.cents, 0)).toBe(q.price_cents);
    expect(q.contribution_cents).toBe(q.price_cents - q.courier_pay_cents - q.variable_costs_cents);
    expect(q.pricing_version).toBe("pilot-pricing-v2");
  });
  it("standard 5 mi (v2): 999 + 875 = 1874, viable", () => { expect(q.price_cents).toBe(1874); expect(q.economically_viable).toBe(true); });
  it("standard 5 mi is not viable standalone under the v3 draft", () => {
    expect(quoteOrder(std, PILOT_PRICING, PILOT_COMPENSATION_V3).economically_viable).toBe(false);
  });
  it("every standalone standard order from 1 to 12 mi is viable under v2 (engaged-hour floor only)", () => {
    for (const mi of [1, 2, 3, 5, 8, 12]) expect(quoteOrder({ ...std, loadedMiles: mi }, PILOT_PRICING, PILOT_COMPENSATION_V2).economically_viable).toBe(true);
  });
  it("B74 v3 draft: paying $20/working hour incl. return makes every standalone order non-viable at list price; batches of 3+ are viable", () => {
    for (const mi of [1, 2, 3, 5, 8, 12]) {
      const solo = quoteOrder({ ...std, loadedMiles: mi }, PILOT_PRICING, PILOT_COMPENSATION_V3);
      expect(solo.economically_viable).toBe(false);
      expect(solo.courier_pay_cents).toBeGreaterThan(quoteOrder({ ...std, loadedMiles: mi }, PILOT_PRICING, PILOT_COMPENSATION_V2).courier_pay_cents);
      expect(solo.breakdown.metrics.est_net_working_hourly_cents as number).toBeGreaterThanOrEqual(2000);
      expect(quoteOrder({ ...std, loadedMiles: mi, batchSize: 3 }, PILOT_PRICING, PILOT_COMPENSATION_V3).economically_viable).toBe(true);
    }
  });
  it("courier pay meets every floor (tips excluded by construction)", () => {
    const m = q.breakdown.metrics;
    expect(q.courier_pay_cents).toBeGreaterThanOrEqual(c.min_guaranteed_cents);
    expect(q.courier_pay_cents).toBeGreaterThanOrEqual(Math.ceil((m.total_miles as number) * c.min_cents_per_total_mile));
    expect(m.est_net_hourly_cents as number).toBeGreaterThanOrEqual(c.min_est_net_hourly_cents);
  });
  it("is deterministic", () => expect(quoteOrder(std, PILOT_PRICING, PILOT_COMPENSATION)).toEqual(q));
  it("applies minimum price for tiny trips", () => {
    const t = quoteOrder({ ...std, loadedMiles: 0.5 }, PILOT_PRICING, PILOT_COMPENSATION);
    expect(t.price_cents).toBe(PILOT_PRICING.params.minimum_price_cents);
    expect(t.breakdown.price.some((l) => l.code === "minimum")).toBe(true);
  });
  it("express applies 1.5x to subtotal", () => {
    const e = quoteOrder({ ...std, serviceLevel: "express" }, PILOT_PRICING, PILOT_COMPENSATION);
    expect(e.price_cents).toBe(2811);
  });
  it("flags excessive expected wait as not viable", () => {
    const w = quoteOrder({ ...std, expectedWaitMinutes: 30 }, PILOT_PRICING, PILOT_COMPENSATION);
    expect(w.economically_viable).toBe(false);
    expect(w.reasons.join(" ")).toMatch(/wait/);
  });
  it("batching improves contribution (shared repositioning)", () => {
    const solo = quoteOrder({ ...std, expectedRepositioningMiles: 4 }, PILOT_PRICING, PILOT_COMPENSATION);
    const batched = quoteOrder({ ...std, expectedRepositioningMiles: 4, batchSize: 4 }, PILOT_PRICING, PILOT_COMPENSATION);
    expect(batched.contribution_cents).toBeGreaterThan(solo.contribution_cents);
  });
});

describe("evaluateOffer (mirrors app_private.offer_economics)", () => {
  const base = { routeMiles: 5, pickupMiles: 1, routeMinutes: 30, revenueCents: 1874, variableCostsCents: 157, avgSpeedMph: 22 };
  it("G06: $2 for 5 miles is rejected on guaranteed, per-mile and hourly floors", () => {
    const e = evaluateOffer({ ...base, payCents: 200 }, c);
    expect(e.ok).toBe(false);
    const r = e.reasons.join(" | ");
    expect(r).toMatch(/guaranteed pay 200 below minimum 700/);
    expect(r).toMatch(/cents per mile/);
    expect(r).toMatch(/net .* cents\/hour below/);
  });
  it("unknown courier position is assumed at the repositioning cap", () => {
    const e = evaluateOffer({ ...base, pickupMiles: null, payCents: 1100 }, c);
    expect(e.metrics.pickup_miles).toBe(c.max_unpaid_repositioning_miles);
    expect(e.metrics.pickup_position_known).toBe(false);
  });
  it("rejects repositioning beyond cap when known", () => {
    const e = evaluateOffer({ ...base, pickupMiles: 8, payCents: 5000 }, c);
    expect(e.reasons.some((x) => x.includes("repositioning"))).toBe(true);
  });
  it("rejects negative platform contribution even when courier floors pass", () => {
    const e = evaluateOffer({ ...base, payCents: 1600 }, c);
    expect(e.reasons.some((x) => x.startsWith("route contribution"))).toBe(true);
  });
  it("minimumViableOfferPay is the exact courier-floor boundary", () => {
    const pay = minimumViableOfferPay(base, c);
    const ok = (p: number) => evaluateOffer({ ...base, payCents: p }, c).reasons.every((x) => x.startsWith("route contribution"));
    expect(ok(pay)).toBe(true);
    expect(ok(pay - 1)).toBe(false);
    expect(pay).toBeGreaterThanOrEqual(courierFloorPay(6, 30, c.default_vehicle_cost_cents_per_mile, c) - 50);
  });
});

describe("remediation ladder (B06)", () => {
  it("returns nothing when viable", () => expect(remediationLadder(std, PILOT_PRICING, PILOT_COMPENSATION)).toEqual([]));
  it("B74 v3: a standalone order's first feasible remedy is batching, not a lower courier floor", () => {
    const ladder = remediationLadder(std, PILOT_PRICING, PILOT_COMPENSATION_V3, { batchCandidates: 3 });
    expect(ladder[0]).toMatchObject({ action: "batch", feasible: true });
    expect(ladder[0]!.quote!.courier_pay_cents).toBeGreaterThanOrEqual(c.min_guaranteed_cents);
  });
  it("orders steps and never lowers courier floors", () => {
    const bad: QuoteInput = { ...std, loadedMiles: 1, expectedRepositioningMiles: 4, expectedWaitMinutes: 12 };
    const base = quoteOrder(bad, PILOT_PRICING, PILOT_COMPENSATION);
    expect(base.economically_viable).toBe(false);
    const ladder = remediationLadder(bad, PILOT_PRICING, PILOT_COMPENSATION, { batchCandidates: 4 });
    expect(ladder.map((s) => s.action)).toEqual(["batch", "reschedule", "reprice", "alternate_capacity", "decline_or_hold"]);
    for (const s of ladder) if (s.quote) expect(s.quote.courier_pay_cents).toBeGreaterThanOrEqual(c.min_guaranteed_cents);
    expect(ladder.at(-1)!.feasible).toBe(true);
  });
  it("reprice step yields a price that restores minimum contribution", () => {
    const bad: QuoteInput = { ...std, loadedMiles: 1, expectedRepositioningMiles: 4, expectedWaitMinutes: 12 };
    const base = quoteOrder(bad, PILOT_PRICING, PILOT_COMPENSATION);
    const step = remediationLadder(bad, PILOT_PRICING, PILOT_COMPENSATION).find((s) => s.action === "reprice")!;
    const required = Number(/at least (\d+)/.exec(step.detail)![1]);
    const p = PILOT_PRICING.params;
    const variable = Math.floor((required * p.processing_fee_bps + 5000) / 10000) + p.processing_fee_fixed_cents + p.insurance_cents_per_order + Math.floor((required * p.exception_reserve_bps + 5000) / 10000);
    const contribution = required - base.courier_pay_cents - variable;
    expect(contribution).toBeGreaterThanOrEqual(Math.max(c.min_platform_contribution_cents, Math.trunc((required * c.min_platform_contribution_bps) / 10000)));
  });
});
