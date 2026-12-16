import { z } from "zod";

const int = z.number().int();

export const MerchantPricingParams = z.object({
  base_cents: int.nonnegative(),
  per_loaded_mile_cents: int.nonnegative(),
  per_extra_stop_cents: int.nonnegative(),
  per_extra_package_cents: int.nonnegative(),
  heavy_threshold_grams: int.positive(),
  heavy_surcharge_cents: int.nonnegative(),
  express_multiplier_bps: int.min(10000),
  scheduled_discount_bps: int.min(0).max(5000),
  minimum_price_cents: int.nonnegative(),
  included_wait_minutes: int.nonnegative(),
  wait_cents_per_minute: int.nonnegative(),
  processing_fee_bps: int.nonnegative(),
  processing_fee_fixed_cents: int.nonnegative(),
  insurance_cents_per_order: int.nonnegative(),
  exception_reserve_bps: int.nonnegative(),
  detour_factor_bps: int.min(10000),
  avg_speed_mph: z.number().positive(),
  service_minutes_per_stop: z.number().nonnegative(),
});
export type MerchantPricingParams = z.infer<typeof MerchantPricingParams>;

export const CourierCompensationParams = z.object({
  base_cents: int.nonnegative(),
  per_total_mile_cents: int.nonnegative(),
  per_minute_cents: int.nonnegative(),
  per_extra_stop_cents: int.nonnegative(),
  min_guaranteed_cents: int.positive(),
  min_cents_per_total_mile: int.nonnegative(),
  min_est_net_hourly_cents: int.nonnegative(),
  default_vehicle_cost_cents_per_mile: int.nonnegative(),
  max_unpaid_repositioning_miles: z.number().nonnegative(),
  max_expected_wait_minutes: int.nonnegative(),
  min_platform_contribution_cents: int.nonnegative(),
  min_platform_contribution_bps: int.min(0).max(10000),
  // B74 (pilot-courier-comp-v3): binding net per working hour incl. attributable return + expected merchant waiting.
  // Optional so historical versions (v1, v2) still parse; absent = the floor does not apply.
  min_est_net_working_hourly_cents: int.nonnegative().optional(),
  attributable_return_bps: int.min(0).max(10000).optional(),
  max_attributable_return_miles: z.number().nonnegative().optional(),
  expected_wait_minutes_per_pickup: int.nonnegative().optional(),
  cancellation: z.object({
    free_cancel_minutes_after_accept: int.nonnegative(),
    before_pickup_min_cents: int.nonnegative(),
    after_arrival_fee_cents: int.nonnegative(),
    included_wait_minutes: int.nonnegative(),
    wait_cents_per_minute: int.nonnegative(),
  }).optional(),
});
export type CourierCompensationParams = z.infer<typeof CourierCompensationParams>;

export interface Policy<T> {
  version: string;
  params: T;
}

/** v1 (retired by D-016): kept for historical quotes and the regression showing why it was retired. */
export const PILOT_PRICING_V1: Policy<MerchantPricingParams> = {
  version: "pilot-pricing-v1",
  params: {
    base_cents: 799,
    per_loaded_mile_cents: 125,
    per_extra_stop_cents: 350,
    per_extra_package_cents: 100,
    heavy_threshold_grams: 9000,
    heavy_surcharge_cents: 300,
    express_multiplier_bps: 15000,
    scheduled_discount_bps: 0,
    minimum_price_cents: 999,
    included_wait_minutes: 5,
    wait_cents_per_minute: 40,
    processing_fee_bps: 290,
    processing_fee_fixed_cents: 30,
    insurance_cents_per_order: 35,
    exception_reserve_bps: 200,
    detour_factor_bps: 13000,
    avg_speed_mph: 22,
    service_minutes_per_stop: 6,
  },
};

export const PILOT_COMPENSATION_V1: Policy<CourierCompensationParams> = {
  version: "pilot-courier-comp-v1",
  params: {
    base_cents: 500,
    per_total_mile_cents: 95,
    per_minute_cents: 20,
    per_extra_stop_cents: 150,
    min_guaranteed_cents: 700,
    min_cents_per_total_mile: 110,
    min_est_net_hourly_cents: 2000,
    default_vehicle_cost_cents_per_mile: 32,
    max_unpaid_repositioning_miles: 5,
    max_expected_wait_minutes: 15,
    min_platform_contribution_cents: 100,
    min_platform_contribution_bps: 1000,
  },
};

/** Mirrors the ACTIVE seeded pricing policy in 20261216060000_pricing_policy_v2.sql (asserted equal in integration tests). */
export const PILOT_PRICING: Policy<MerchantPricingParams> = {
  version: "pilot-pricing-v2",
  params: { ...PILOT_PRICING_V1.params, base_cents: 999, per_loaded_mile_cents: 175, minimum_price_cents: 1199 },
};
/** Active compensation policy (D-016); floors identical to v1. */
export const PILOT_COMPENSATION_V2: Policy<CourierCompensationParams> = {
  version: "pilot-courier-comp-v2",
  params: { ...PILOT_COMPENSATION_V1.params, base_cents: 300, per_total_mile_cents: 70, per_minute_cents: 20, per_extra_stop_cents: 100 },
};
/** Mirrors the DRAFT policy in 20261226000000_b74_courier_true_economics.sql: v2 + the working-hour floor incl. return. */
export const PILOT_COMPENSATION_V3: Policy<CourierCompensationParams> = {
  version: "pilot-courier-comp-v3",
  params: {
    ...PILOT_COMPENSATION_V2.params,
    min_est_net_working_hourly_cents: 2000, attributable_return_bps: 10000, max_attributable_return_miles: 10, expected_wait_minutes_per_pickup: 3,
    cancellation: { free_cancel_minutes_after_accept: 2, before_pickup_min_cents: 300, after_arrival_fee_cents: 500, included_wait_minutes: 5, wait_cents_per_minute: 34 },
  },
};
/** Mirrors the ACTIVE compensation policy (asserted equal in integration tests). v3 activation awaits D-047. */
export const PILOT_COMPENSATION: Policy<CourierCompensationParams> = PILOT_COMPENSATION_V2;

/** D-002: simulation-only allocation hypothesis. Never used for binding pricing. */
export const ALLOCATION_HYPOTHESIS_70_18_12 = {
  courier_bps: 7000,
  platform_bps: 1800,
  territory_operator_bps: 1200,
  binding: false,
} as const;
