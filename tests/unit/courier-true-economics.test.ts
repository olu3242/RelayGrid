import { describe, expect, it } from "vitest";
import { CourierCompensationParams, PILOT_COMPENSATION_V2, PILOT_COMPENSATION_V3 } from "@/domains/pricing/policy";
import { attributableReturnMiles, courierFloorPay, evaluateOffer, minimumViableOfferPay, offerRemediation } from "@/domains/pricing/engine";

const c = PILOT_COMPENSATION_V3.params;
const route = { routeMiles: 6, pickupMiles: 2, routeMinutes: 30, revenueCents: 4000, variableCostsCents: 200, avgSpeedMph: 22, returnMiles: 6, pickups: 1 };

describe("B74 policy v3", () => {
  it("parses, keeps every v2 parameter and adds the working-hour floor", () => {
    expect(CourierCompensationParams.safeParse(c).success).toBe(true);
    for (const [k, v] of Object.entries(PILOT_COMPENSATION_V2.params)) expect(c[k as keyof typeof c]).toEqual(v);
    expect(c.min_est_net_working_hourly_cents).toBe(2000);
  });
  it("v2 still parses (historical versions have no working floor)", () => {
    expect(CourierCompensationParams.parse(PILOT_COMPENSATION_V2.params).min_est_net_working_hourly_cents).toBeUndefined();
  });
});

describe("attributable return", () => {
  it("is the return capped at the policy maximum, the cap when unknown, and 0 without the floor", () => {
    expect(attributableReturnMiles(4, c)).toBe(4);
    expect(attributableReturnMiles(25, c)).toBe(10);
    expect(attributableReturnMiles(null, c)).toBe(10);
    expect(attributableReturnMiles(4, PILOT_COMPENSATION_V2.params)).toBe(0);
    expect(attributableReturnMiles(4, { ...c, attributable_return_bps: 5000 })).toBe(2);
  });
});

describe("evaluateOffer (mirror of offer_economics)", () => {
  it("minimum viable pay clears >= $20 per working hour incl. return, and one cent less does not", () => {
    const pay = minimumViableOfferPay(route, c);
    const ok = evaluateOffer({ ...route, payCents: pay }, c);
    expect(ok.metrics.est_net_working_hourly_cents as number).toBeGreaterThanOrEqual(2000);
    expect(ok.metrics.est_net_hourly_cents as number).toBeGreaterThanOrEqual(2000);
    expect(ok.reasons.filter((r) => !r.includes("contribution"))).toEqual([]);
    expect(evaluateOffer({ ...route, payCents: pay - 1 }, c).reasons.some((r) => r.includes("per working hour"))).toBe(true);
  });
  it("L26: the v2 engaged-hour minimum fails the v3 working-hour floor", () => {
    const v2pay = minimumViableOfferPay(route, PILOT_COMPENSATION_V2.params);
    const e = evaluateOffer({ ...route, payCents: v2pay }, c);
    expect(e.reasons.some((r) => r.includes("per working hour"))).toBe(true);
    expect(minimumViableOfferPay(route, c)).toBeGreaterThan(v2pay);
  });
  it("expected merchant waiting is engaged time", () => {
    const e = evaluateOffer({ ...route, pickups: 2, payCents: 3000 }, c);
    expect(e.metrics.merchant_wait_minutes).toBe(6);
  });
  it("retains the $2-for-5-miles rejection", () => {
    const e = evaluateOffer({ ...route, routeMiles: 5, payCents: 200 }, c);
    expect(e.ok).toBe(false);
    expect(e.reasons.length).toBeGreaterThanOrEqual(4);
  });
  it("tips never enter the floors (no tip input exists)", () => {
    expect(Object.keys(evaluateOffer({ ...route, payCents: 3000 }, c).metrics).some((k) => k.includes("tip"))).toBe(false);
  });
});

describe("courierFloorPay working floor", () => {
  it("raises the floor only when a return is supplied under v3", () => {
    const base = courierFloorPay(8, 30, 32, c);
    expect(courierFloorPay(8, 30, 32, c, { miles: 6, minutes: 17 })).toBeGreaterThan(base);
    expect(courierFloorPay(8, 30, 32, PILOT_COMPENSATION_V2.params, { miles: 6, minutes: 17 })).toBe(base);
  });
});

describe("offerRemediation", () => {
  it("orders consolidate -> reschedule -> reprice -> hold, and never proposes lower courier pay", () => {
    const steps = offerRemediation(["route contribution -50 cents below minimum 189"], { compatibleOrders: 2 });
    expect(steps.map((s) => s.action)).toEqual(["consolidate", "reschedule", "reprice", "hold_or_decline"]);
    expect(steps[2]!.detail).toContain("human approval");
    expect(steps.some((s) => /lower|reduce/i.test(s.detail) && !/never/i.test(s.detail))).toBe(false);
    expect(offerRemediation([])).toEqual([]);
  });
});
