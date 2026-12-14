-- D-016: pilot pricing/compensation v2. v1 failed its own economics in the B13 simulation (every standalone
-- standard order had negative contribution; courier formula paid ~$28-32/h net, above the $20-25 target band
-- while the platform lost ~$2.7k/month at 45 deliveries/day). v2 keeps every courier floor unchanged
-- (700c guaranteed, 110c/total mile, $20/h est. net, tips excluded) and re-balances list price and formula.
-- Still a PILOT HYPOTHESIS: payments_mode stays 'simulation'; no real transaction is enabled by this file.
-- v1 rows are retained (params immutable) and retired, so historical quotes keep their exact policy.

insert into public.pricing_policies (kind, version, status, binding, params, notes) values
('merchant_pricing', 'pilot-pricing-v2', 'draft', false, '{
  "base_cents": 999, "per_loaded_mile_cents": 175, "per_extra_stop_cents": 350, "per_extra_package_cents": 100,
  "heavy_threshold_grams": 9000, "heavy_surcharge_cents": 300, "express_multiplier_bps": 15000, "scheduled_discount_bps": 0,
  "minimum_price_cents": 1199, "included_wait_minutes": 5, "wait_cents_per_minute": 40,
  "processing_fee_bps": 290, "processing_fee_fixed_cents": 30, "insurance_cents_per_order": 35, "exception_reserve_bps": 200,
  "detour_factor_bps": 13000, "avg_speed_mph": 22, "service_minutes_per_stop": 6
}', 'D-016 San Antonio pilot list pricing v2. Hypothesis pending real operating data and merchant price testing.'),
('courier_compensation', 'pilot-courier-comp-v2', 'draft', false, '{
  "base_cents": 300, "per_total_mile_cents": 70, "per_minute_cents": 20, "per_extra_stop_cents": 100,
  "min_guaranteed_cents": 700, "min_cents_per_total_mile": 110, "min_est_net_hourly_cents": 2000,
  "default_vehicle_cost_cents_per_mile": 32, "max_unpaid_repositioning_miles": 5, "max_expected_wait_minutes": 15,
  "min_platform_contribution_cents": 100, "min_platform_contribution_bps": 1000
}', 'D-016 v2 formula; floors identical to v1 and exclude tips. Pay = max(formula, floors).');

update public.pricing_policies set status = 'retired' where version in ('pilot-pricing-v1', 'pilot-courier-comp-v1');
update public.pricing_policies set status = 'active', binding = true, activated_at = now()
 where version in ('pilot-pricing-v2', 'pilot-courier-comp-v2');
select app_private.audit(null, 'pricing_policy.activated', 'pricing_policy', id::text, null,
       jsonb_build_object('version', version, 'decision', 'D-016', 'via', 'migration'))
  from public.pricing_policies where version in ('pilot-pricing-v2', 'pilot-courier-comp-v2');
