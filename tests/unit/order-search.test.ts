import { describe, expect, it } from "vitest";
import { likeContains, orderQuery, parseOrderFilter } from "@/domains/orders/search";
import { holdsEverySingle, policyChanges, policySamples } from "@/domains/economics/policy-diff";
import { mergeTerms, nextEvidence } from "@/domains/commercial/evidence";

describe("B97 order search", () => {
  it("keeps what it understands and drops the rest", () => {
    expect(parseOrderFilter({ q: "  Rosa ", status: "delivered", from: "2026-12-01", to: "2026-12-31", before: "00000000-0000-0000-0000-0000000000a1" }))
      .toEqual({ q: "Rosa", group: "delivered", from: "2026-12-01", to: "2026-12-31", before: "00000000-0000-0000-0000-0000000000a1" });
    expect(parseOrderFilter({ q: ["a", "b"], status: "constructor", from: "2026-02-30", to: "soon", before: "1 or 1=1" })).toEqual({ q: "", group: null, from: null, to: null, before: null });
  });
  it("treats wildcards as text", () => { expect(likeContains("50%_\\")).toBe("%50\\%\\_\\\\%"); });
  it("carries the filter to the next page", () => { expect(orderQuery(parseOrderFilter({ q: "a b", status: "active" }), "x")).toBe("q=a+b&status=active&before=x"); });
});

describe("B99 commercial evidence", () => {
  it("asks for one step at a time", () => { expect([nextEvidence("PROSPECT"), nextEvidence("PILOT_COMMITTED"), nextEvidence("ACTIVE"), nextEvidence("DECLINED")]).toEqual(["INTERVIEWED", "ACTIVE", null, null]); });
  it("stores dollars as cents, keeps terms it does not show, and removes an emptied one", () => {
    expect(mergeTerms({ cancellation_cents: 300, redelivery_cents: 500 }, { return_cents: "7.25", redelivery_cents: " " })).toEqual({ cancellation_cents: 300, return_cents: 725 });
    expect(mergeTerms({}, { return_cents: "0" })).toEqual({ return_cents: 0 });
    for (const bad of ["-1", "x", "1001"]) expect(() => mergeTerms({}, { return_cents: bad })).toThrow(/dollars/);
  });
});

describe("B100 policy changes", () => {
  it("lists additions, removals and changed values, including nested ones", () => {
    expect(policyChanges({ base: 1, gone: 2, same: 3 }, { base: 5, same: 3, cancel: { fee: 9 } })).toEqual([
      { key: "base", from: "1", to: "5" }, { key: "cancel.fee", from: "not set", to: "9" }, { key: "gone", from: "2", to: "removed" }]);
  });
  it("warns when a pay policy would hold every single delivery, and not before", () => {
    const pricing = { version: "p", params: { base_cents: 999, avg_speed_mph: 22, detour_factor_bps: 13000, processing_fee_bps: 290, minimum_price_cents: 1199, per_extra_stop_cents: 350, exception_reserve_bps: 200, heavy_surcharge_cents: 300,
      heavy_threshold_grams: 9000, included_wait_minutes: 5, per_loaded_mile_cents: 175, wait_cents_per_minute: 40, express_multiplier_bps: 15000, scheduled_discount_bps: 0, per_extra_package_cents: 100, service_minutes_per_stop: 6,
      insurance_cents_per_order: 35, processing_fee_fixed_cents: 30 } };
    const v2 = { base_cents: 300, per_minute_cents: 20, min_guaranteed_cents: 700, per_extra_stop_cents: 100, per_total_mile_cents: 70, min_cents_per_total_mile: 110, min_est_net_hourly_cents: 2000, max_expected_wait_minutes: 15,
      min_platform_contribution_bps: 1000, max_unpaid_repositioning_miles: 5, min_platform_contribution_cents: 100, default_vehicle_cost_cents_per_mile: 32 };
    expect(holdsEverySingle(policySamples(pricing, { version: "v2", params: v2 }))).toBe(false);
    const v3 = policySamples(pricing, { version: "v3", params: { ...v2, min_est_net_working_hourly_cents: 2000, attributable_return_bps: 10000, max_attributable_return_miles: 10, expected_wait_minutes_per_pickup: 3 } });
    expect(holdsEverySingle(v3)).toBe(true);
    expect(v3.find((x) => x.batch === 3)!.held).toBe(false);
  });
});
