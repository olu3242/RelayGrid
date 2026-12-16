-- B74: courier true economics and pay protection (L26) + WF15 cancellation compensation (L24).
--
-- Before B74 the binding floor was estimated net per ENGAGED hour (pickup repositioning + route), and dispatch paid exactly
-- that floor, so counting the drive home the same routes netted ~$17 per working hour. B74 adds a versioned pilot policy
-- (pilot-courier-comp-v3) whose binding measure is estimated net per WORKING hour including attributable return travel and
-- expected merchant waiting. Every v2 floor is kept (stronger protections preserved): v3 = v2 params + new floors.
--
-- Attributable return: the drive from the last stop back to the courier's base, capped at max_attributable_return_miles and
-- scaled by attributable_return_bps (10000 = the whole return is charged to the route). Position unknown -> the cap
-- (conservative for the courier). Pickup repositioning is already measured from the same base, so a route is costed as
-- base -> pickup -> ... -> last stop -> base; nothing is counted twice.
--
-- Tips are never included. Pay is never reduced; when economics fail the remedy is consolidate -> reschedule -> reprice ->
-- hold/decline (src/domains/pricing/engine.ts offerRemediation), never a lower courier floor.

------------------------------------------------------------------------------------------------------------------------
-- 1. Versioned pilot policy v3, created as a reviewable DRAFT. Activation is a founder decision (D-047): under v3 no
--    standalone order is viable at pilot-pricing-v2 list price (batches of 3+ are; see tests/unit/pricing.test.ts), so
--    activating it without consolidation or repricing would refuse every single-order quote. Every v3 check below is
--    implemented and applies as soon as the active policy defines the parameters (tests activate it to verify).
------------------------------------------------------------------------------------------------------------------------
insert into public.pricing_policies (kind, version, status, binding, params, notes)
select 'courier_compensation', 'pilot-courier-comp-v3', 'draft', false,
       params || '{
         "min_est_net_working_hourly_cents": 2000,
         "attributable_return_bps": 10000,
         "max_attributable_return_miles": 10,
         "expected_wait_minutes_per_pickup": 3,
         "cancellation": {
           "free_cancel_minutes_after_accept": 2,
           "before_pickup_min_cents": 300,
           "after_arrival_fee_cents": 500,
           "included_wait_minutes": 5,
           "wait_cents_per_minute": 34
         }
       }'::jsonb,
       'B74 DRAFT (D-047 pending founder decision): v2 floors unchanged plus est. net >= $20 per working hour including attributable return travel and '
       || 'expected merchant waiting; WF15 cancellation compensation parameters. Tips excluded. Pilot hypothesis, reviewable.'
  from public.pricing_policies where version = 'pilot-courier-comp-v2';

select app_private.audit(null, 'pricing_policy.drafted', 'pricing_policy', id::text, null,
       jsonb_build_object('version', version, 'decision_pending', 'D-047', 'via', 'migration 20261226000000_b74', 'stronger_than', 'pilot-courier-comp-v2'))
  from public.pricing_policies where version = 'pilot-courier-comp-v3';

------------------------------------------------------------------------------------------------------------------------
-- 2. Offer economics: every component separately; binding working-hour floor when the policy defines it
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.offer_economics(p_route uuid, p_courier uuid, p_pay int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare comp jsonb := (public.active_policy('courier_compensation')).params;
        pr jsonb := (public.active_policy('merchant_pricing')).params;
        r public.routes; c public.courier_profiles; s1 public.route_stops; sn public.route_stops;
        v_speed numeric; v_service numeric; v_stops int; v_pickups int;
        v_pickup numeric; v_return numeric; v_total numeric; v_route_floor int; v_route_min int; v_minutes int; v_working int;
        v_vcost int; v_vehicle int; v_parking int; v_tolls int; v_expenses int; v_net int; v_contrib int; v_min_contrib int;
        v_parcels int; v_weight int; v_reasons text[] := '{}'; v_pickup_known boolean; v_net_hourly int;
        v_loaded numeric := 0; v_between numeric := 0; v_route_miles numeric; v_wait int; v_wait_per int;
        v_has_working boolean; v_attr_return numeric; v_attr_return_min int; v_attr_working int; v_return_vehicle int;
        v_working_net int; v_working_hourly int; v_min_working int; v_min_pay int; leg record;
begin
  select * into r from public.routes where id = p_route;
  select * into c from public.courier_profiles where user_id = p_courier;
  select * into s1 from public.route_stops where route_id = p_route order by seq limit 1;
  select * into sn from public.route_stops where route_id = p_route order by seq desc limit 1;
  select count(*), count(*) filter (where kind = 'pickup') into v_stops, v_pickups from public.route_stops where route_id = p_route;
  v_speed := (pr->>'avg_speed_mph')::numeric;
  v_service := coalesce((pr->>'service_minutes_per_stop')::numeric, 0);
  v_has_working := comp ? 'min_est_net_working_hourly_cents';
  -- loaded (parcel aboard) vs empty legs between stops, from the stop sequence itself
  for leg in
    select s.lat, s.lng, lag(s.lat) over w plat, lag(s.lng) over w plng,
           coalesce(sum(case when s.kind = 'pickup' then 1 else -1 end) over (w rows between unbounded preceding and 1 preceding), 0) aboard
      from public.route_stops s where s.route_id = p_route window w as (order by s.seq)
  loop
    if leg.plat is not null then
      if leg.aboard > 0 then v_loaded := v_loaded + app_private.road_miles(leg.plat, leg.plng, leg.lat, leg.lng);
      else v_between := v_between + app_private.road_miles(leg.plat, leg.plng, leg.lat, leg.lng); end if;
    end if;
  end loop;
  -- approximate distances never lower the pay basis (D-024): the larger of the planner's and the stop-sequence miles
  v_route_miles := greatest(r.total_miles, v_loaded + v_between);
  v_pickup_known := c.home_lat is not null and c.home_lng is not null;
  v_pickup := case when v_pickup_known then app_private.road_miles(c.home_lat, c.home_lng, s1.lat, s1.lng)
                   else (comp->>'max_unpaid_repositioning_miles')::numeric end;   -- conservative when position unknown
  v_return := case when v_pickup_known and sn.lat is not null then app_private.road_miles(sn.lat, sn.lng, c.home_lat, c.home_lng) end;
  v_total := v_route_miles + v_pickup;
  v_route_floor := ceil(v_route_miles / v_speed * 60 + v_stops * v_service)::int;
  v_route_min := greatest(r.est_minutes, v_route_floor);
  v_wait_per := coalesce((comp->>'expected_wait_minutes_per_pickup')::int, 0);
  v_wait := v_pickups * v_wait_per;
  v_minutes := v_route_min + ceil(v_pickup / v_speed * 60)::int + v_wait;
  v_working := v_minutes + coalesce(ceil(v_return / v_speed * 60)::int, 0);
  v_vcost := coalesce(c.vehicle_cost_cents_per_mile, (comp->>'default_vehicle_cost_cents_per_mile')::int);
  v_vehicle := round(v_total * v_vcost)::int;
  v_parking := greatest(coalesce((r.plan->'courier_expenses'->>'parking_cents')::int, 0), 0);
  v_tolls := greatest(coalesce((r.plan->'courier_expenses'->>'toll_cents')::int, 0), 0);
  v_expenses := v_vehicle + v_parking + v_tolls;
  v_net := p_pay - v_expenses;
  v_net_hourly := v_net * 60 / greatest(v_minutes, 1);
  -- attributable return (binding under v3)
  v_attr_return := case when v_has_working then
      round(case when v_return is not null then least(v_return, (comp->>'max_attributable_return_miles')::numeric)
                 else (comp->>'max_attributable_return_miles')::numeric end
            * coalesce((comp->>'attributable_return_bps')::int, 10000) / 10000.0, 2)
    else coalesce(v_return, 0) end;
  v_attr_return_min := ceil(v_attr_return / v_speed * 60)::int;
  v_attr_working := v_minutes + v_attr_return_min;
  v_return_vehicle := round(v_attr_return * v_vcost)::int;
  v_working_net := v_net - v_return_vehicle;
  v_working_hourly := v_working_net * 60 / greatest(v_attr_working, 1);
  v_min_working := coalesce((comp->>'min_est_net_working_hourly_cents')::int, 0);
  v_contrib := r.revenue_cents - p_pay - r.variable_costs_cents;
  v_min_contrib := greatest((comp->>'min_platform_contribution_cents')::int, (r.revenue_cents * (comp->>'min_platform_contribution_bps')::int / 10000));
  -- smallest pay that clears every courier floor (closed form of the checks below; integer division truncates)
  v_min_pay := greatest((comp->>'min_guaranteed_cents')::int,
                        ceil(v_total * (comp->>'min_cents_per_total_mile')::numeric)::int,
                        v_expenses + ceil((comp->>'min_est_net_hourly_cents')::numeric * greatest(v_minutes, 1) / 60)::int,
                        case when v_has_working then v_expenses + v_return_vehicle + ceil(v_min_working::numeric * greatest(v_attr_working, 1) / 60)::int else 0 end);
  select coalesce(sum(o.package_count), 0), coalesce(sum(coalesce(o.weight_grams, 0)), 0) into v_parcels, v_weight
    from public.delivery_orders o where o.route_id = p_route and o.status <> 'cancelled';
  if p_pay < (comp->>'min_guaranteed_cents')::int then
    v_reasons := array_append(v_reasons, format('guaranteed pay %s below minimum %s cents', p_pay, comp->>'min_guaranteed_cents')); end if;
  if p_pay < ceil(v_total * (comp->>'min_cents_per_total_mile')::numeric) then
    v_reasons := array_append(v_reasons, format('pay %s cents for %s total miles is below %s cents per mile', p_pay, round(v_total, 2), comp->>'min_cents_per_total_mile')); end if;
  if v_net_hourly < (comp->>'min_est_net_hourly_cents')::int then
    v_reasons := array_append(v_reasons, format('estimated net %s cents/hour below minimum %s', v_net_hourly, comp->>'min_est_net_hourly_cents')); end if;
  if v_has_working and v_working_hourly < v_min_working then
    v_reasons := array_append(v_reasons, format('estimated net %s cents per working hour (incl. %s mi attributable return) below minimum %s',
      v_working_hourly, v_attr_return, v_min_working)); end if;
  if v_pickup > (comp->>'max_unpaid_repositioning_miles')::numeric and v_pickup_known then
    v_reasons := array_append(v_reasons, format('pickup repositioning %s miles exceeds %s', round(v_pickup, 2), comp->>'max_unpaid_repositioning_miles')); end if;
  if v_contrib < v_min_contrib then
    v_reasons := array_append(v_reasons, format('route contribution %s cents below minimum %s', v_contrib, v_min_contrib)); end if;
  if v_parcels > c.capacity_parcels or v_weight > c.max_weight_grams then
    v_reasons := array_append(v_reasons, 'route exceeds vehicle capacity'); end if;
  return jsonb_build_object('ok', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons),
    'policy_version', (public.active_policy('courier_compensation')).version,
    'metrics', jsonb_build_object('guaranteed_pay_cents', p_pay, 'route_miles', round(v_route_miles, 2), 'pickup_miles', round(v_pickup, 2),
      'pickup_position_known', v_pickup_known, 'total_miles', round(v_total, 2), 'est_minutes', v_minutes,
      'vehicle_cost_cents_per_mile', v_vcost, 'est_net_cents', v_net,
      'est_gross_hourly_cents', p_pay * 60 / greatest(v_minutes, 1), 'est_net_hourly_cents', v_net_hourly,
      'est_net_working_hourly_cents', v_working_hourly, 'min_floor_pay_cents', v_min_pay,
      'cents_per_total_mile', case when v_total > 0 then round(p_pay / v_total) end,
      'route_revenue_cents', r.revenue_cents, 'route_contribution_cents', v_contrib, 'min_contribution_cents', v_min_contrib,
      'distance_source', r.distance_source, 'parcels', v_parcels, 'weight_grams', v_weight),
    'breakdown', jsonb_build_object(
      'planner_route_minutes', r.est_minutes, 'db_route_minutes_floor', v_route_floor, 'route_minutes_used', v_route_min,
      'stops', v_stops, 'pickups', v_pickups, 'service_minutes_per_stop', v_service,
      'delivery_service_minutes', ceil(v_stops * v_service)::int, 'merchant_wait_minutes', v_wait,
      'pickup_travel_minutes', ceil(v_pickup / v_speed * 60)::int, 'pickup_travel_miles', round(v_pickup, 2),
      'loaded_miles', round(v_loaded, 2), 'between_stops_empty_miles', round(v_between, 2),
      'route_miles_loaded_and_between_stops', round(v_route_miles, 2),
      'return_miles', round(v_return, 2), 'return_position_known', v_return is not null,
      'attributable_return_miles', v_attr_return, 'attributable_return_minutes', v_attr_return_min,
      'deadhead_miles', round(v_pickup + v_between + v_attr_return, 2),
      'vehicle_cost_cents', v_vehicle, 'return_vehicle_cost_cents', v_return_vehicle, 'parking_cents', v_parking, 'toll_cents', v_tolls,
      'courier_expenses_cents', v_expenses + v_return_vehicle,
      'engaged_minutes', v_minutes, 'attributable_working_minutes', v_attr_working, 'total_working_minutes', v_working),
    'measures', jsonb_build_object(
      'binding', case when v_has_working then 'est_net_per_working_hour_incl_attributable_return' else 'est_net_per_engaged_hour' end,
      'guaranteed_pay_cents', p_pay, 'tips_included', false,
      'gross_per_engaged_hour_cents', p_pay * 60 / greatest(v_minutes, 1),
      'est_net_cents', v_net, 'est_net_per_engaged_hour_cents', v_net_hourly,
      'est_net_per_working_hour_incl_attributable_return_cents', v_working_hourly,
      'est_net_per_working_hour_cents_kpi', (v_net - coalesce(round(v_return * v_vcost)::int, 0)) * 60 / greatest(v_working, 1)));
end; $$;
revoke all on function app_private.offer_economics(uuid, uuid, int) from public;

------------------------------------------------------------------------------------------------------------------------
-- 3. Quote: the same working-hour floor, with a conservative return bound (triangle inequality: dropoff->base <=
--    dropoff->pickup + pickup->base), shared across the quote's batch like repositioning
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.quote_courier_floor_reasons(p_order public.delivery_orders, p_quote jsonb) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare comp jsonb := (public.active_policy('courier_compensation')).params;
        pr jsonb := (public.active_policy('merchant_pricing')).params;
        m jsonb := p_quote->'breakdown'->'metrics'; v_pay int := (p_quote->>'courier_pay_cents')::int;
        v_db_loaded numeric; v_loaded numeric; v_total numeric; v_minutes int; v_floor_min int; v_vcost int; v_net_hourly int;
        v_batch int; v_repos numeric; v_ret numeric; v_ret_min int; v_working_hourly int; v_reasons text[] := '{}';
begin
  if m is null or v_pay is null then return array['quote has no courier metrics']; end if;
  v_loaded := coalesce((m->>'loaded_miles')::numeric, 0);
  v_db_loaded := case when p_order.pickup_lat is not null and p_order.dropoff_lat is not null
                      then app_private.road_miles(p_order.pickup_lat, p_order.pickup_lng, p_order.dropoff_lat, p_order.dropoff_lng) end;
  if v_db_loaded is not null and v_loaded < v_db_loaded - 0.05 then
    v_reasons := array_append(v_reasons, format('quote loaded miles %s understate database distance %s', v_loaded, round(v_db_loaded, 2))); end if;
  v_total := greatest(coalesce((m->>'total_miles')::numeric, 0), coalesce(v_db_loaded, 0) + coalesce((m->>'repositioning_miles')::numeric, 0));
  v_floor_min := ceil(v_total / (pr->>'avg_speed_mph')::numeric * 60 + coalesce((pr->>'service_minutes_per_stop')::numeric, 0) * 2)::int;
  v_minutes := greatest(coalesce((m->>'est_minutes')::int, 0), v_floor_min);
  v_vcost := coalesce((m->>'vehicle_cost_cents_per_mile')::int, (comp->>'default_vehicle_cost_cents_per_mile')::int);
  v_net_hourly := (v_pay - round(v_total * v_vcost)::int) * 60 / greatest(v_minutes, 1);
  if v_pay < (comp->>'min_guaranteed_cents')::int then
    v_reasons := array_append(v_reasons, format('quoted courier pay %s below minimum %s cents', v_pay, comp->>'min_guaranteed_cents')); end if;
  if v_pay < ceil(v_total * (comp->>'min_cents_per_total_mile')::numeric) then
    v_reasons := array_append(v_reasons, format('quoted courier pay %s for %s miles below %s cents per mile', v_pay, round(v_total, 2), comp->>'min_cents_per_total_mile')); end if;
  if v_net_hourly < (comp->>'min_est_net_hourly_cents')::int then
    v_reasons := array_append(v_reasons, format('quoted courier net %s cents/hour below minimum %s', v_net_hourly, comp->>'min_est_net_hourly_cents')); end if;
  if comp ? 'min_est_net_working_hourly_cents' then
    v_batch := greatest(coalesce((m->>'batch_size')::int, 1), 1);
    v_repos := coalesce((m->>'repositioning_miles')::numeric, 0) * v_batch;
    v_ret := round(least((comp->>'max_attributable_return_miles')::numeric, greatest(v_loaded, coalesce(v_db_loaded, 0)) + v_repos)
                   * coalesce((comp->>'attributable_return_bps')::int, 10000) / 10000.0 / v_batch, 2);
    v_ret := greatest(v_ret, coalesce((m->>'attributable_return_miles')::numeric, 0));
    v_ret_min := ceil(v_ret / (pr->>'avg_speed_mph')::numeric * 60)::int;
    v_working_hourly := (v_pay - round(v_total * v_vcost)::int - round(v_ret * v_vcost)::int) * 60 / greatest(v_minutes + v_ret_min, 1);
    if v_working_hourly < (comp->>'min_est_net_working_hourly_cents')::int then
      v_reasons := array_append(v_reasons, format('quoted courier net %s cents per working hour (incl. %s mi attributable return) below minimum %s',
        v_working_hourly, v_ret, comp->>'min_est_net_working_hourly_cents')); end if;
  end if;
  return v_reasons;
end; $$;
revoke all on function app_private.quote_courier_floor_reasons(public.delivery_orders, jsonb) from public;

------------------------------------------------------------------------------------------------------------------------
-- 4. WF15: courier compensation on cancellation and on operations reassignment
------------------------------------------------------------------------------------------------------------------------
create table public.courier_cancellation_compensation (
  id uuid primary key default gen_random_uuid(),
  assessment_key text not null unique,                       -- one assessment per (cause, order|route, courier): no duplicates
  order_id uuid references public.delivery_orders(id) on delete cascade,
  route_id uuid not null references public.routes(id) on delete cascade,
  courier_user_id uuid not null references public.courier_profiles(user_id),
  cause text not null check (cause in ('order_cancelled','route_reassigned','order_returned')),
  phase text not null check (phase in ('before_pickup','after_arrival','after_pickup','during_return')),
  amount_cents int not null check (amount_cents >= 0),
  covered_by text not null check (covered_by in ('cancellation_compensation','route_guarantee_retained','attempt_and_return_pay','free_cancel_window')),
  components jsonb not null default '{}',
  policy_version text not null,
  entry_id uuid references public.journal_entries(id),
  created_at timestamptz not null default now()
);
create index courier_cancellation_compensation_courier_idx on public.courier_cancellation_compensation(courier_user_id, created_at desc);
create index courier_cancellation_compensation_route_idx on public.courier_cancellation_compensation(route_id);
create index courier_cancellation_compensation_order_idx on public.courier_cancellation_compensation(order_id);
create index courier_cancellation_compensation_entry_idx on public.courier_cancellation_compensation(entry_id);
alter table public.courier_cancellation_compensation enable row level security;
revoke all on public.courier_cancellation_compensation from anon, authenticated;
grant select on public.courier_cancellation_compensation to authenticated;
create policy ccc_ops_read on public.courier_cancellation_compensation for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy ccc_self_read on public.courier_cancellation_compensation for select to authenticated
  using (courier_user_id = (select auth.uid()));
create trigger courier_cancellation_compensation_append_only before update or delete on public.courier_cancellation_compensation
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();

-- Assess (and post, at most once) the compensation owed to the committed courier when work is taken away.
--   before_pickup : accepted, not yet at the pickup. Free for free_cancel_minutes_after_accept, then
--                   max(before_pickup_min, pickup travel x per-mile floor + pickup vehicle cost), capped at the guarantee.
--   after_arrival : at the pickup. arrival fee + pickup travel + waiting beyond included_wait_minutes.
--   after_pickup / during_return : custody cannot be abandoned (no cancel transition); the attempt and the return are paid
--                   exactly once by the recovery flow (G30/G35). Recorded as covered, no second payment.
-- When other active orders keep the route, the guarantee is retained (order_courier_pay redistributes it); only waiting
-- beyond the included minutes at an arrived pickup is added.
create or replace function app_private.assess_courier_compensation(p_key text, p_cause text, p_route uuid, p_courier uuid,
                                                                   p_order uuid, p_phase text) returns public.courier_cancellation_compensation
language plpgsql security definer set search_path = '' as $$
declare pol public.pricing_policies := public.active_policy('courier_compensation'); comp jsonb; cx jsonb;
        r public.routes; v_row public.courier_cancellation_compensation; v_acc public.route_offers; v_stop public.route_stops;
        v_retained boolean; v_amount int := 0; v_covered text; v_pickup numeric; v_vcost int; v_waited int := 0; v_wait_pay int := 0;
        v_travel int := 0; v_entry uuid; v_components jsonb; v_arrived timestamptz;
begin
  select * into v_row from public.courier_cancellation_compensation where assessment_key = p_key;
  if found then return v_row; end if;                                         -- replay: nothing new
  comp := pol.params; cx := coalesce(comp->'cancellation', '{}');
  select * into r from public.routes where id = p_route;
  select * into v_acc from public.route_offers where route_id = p_route and courier_user_id = p_courier and status in ('accepted','withdrawn')
   and acceptance_economics is not null order by responded_at desc limit 1;
  v_pickup := coalesce((v_acc.acceptance_economics->'metrics'->>'pickup_miles')::numeric, (comp->>'max_unpaid_repositioning_miles')::numeric);
  v_vcost := coalesce((v_acc.acceptance_economics->'metrics'->>'vehicle_cost_cents_per_mile')::int, (comp->>'default_vehicle_cost_cents_per_mile')::int);
  v_retained := p_cause = 'order_cancelled' and exists (select 1 from public.delivery_orders o where o.route_id = p_route
                  and o.id is distinct from p_order and o.status <> 'cancelled');
  if p_order is not null then
    select * into v_stop from public.route_stops where route_id = p_route and order_id = p_order and kind = 'pickup';
    -- arrival time: the stop's own stamp, else the order's arrived_pickup transition while on this route (after acceptance)
    v_arrived := coalesce(v_stop.arrived_at, (select max(e.created_at) from public.order_events e where e.order_id = p_order
                   and e.to_status = 'arrived_pickup' and e.created_at >= coalesce(v_acc.responded_at, '-infinity'::timestamptz)));
    if v_arrived is not null then
      v_waited := greatest(0, floor(extract(epoch from (now() - v_arrived)) / 60)::int - coalesce((cx->>'included_wait_minutes')::int, 0));
      v_wait_pay := v_waited * coalesce((cx->>'wait_cents_per_minute')::int, 0);
    end if;
  end if;
  v_travel := greatest(ceil(v_pickup * (comp->>'min_cents_per_total_mile')::numeric)::int, 0) + round(v_pickup * v_vcost)::int;
  if p_phase in ('after_pickup','during_return') then
    v_covered := 'attempt_and_return_pay';
  elsif v_retained then
    v_covered := 'route_guarantee_retained';
    v_amount := case when p_phase = 'after_arrival' then v_wait_pay else 0 end;
  elsif p_phase = 'before_pickup' and v_acc.responded_at is not null
        and now() < v_acc.responded_at + make_interval(mins => coalesce((cx->>'free_cancel_minutes_after_accept')::int, 0)) then
    v_covered := 'free_cancel_window';
  elsif p_phase = 'before_pickup' then
    v_covered := 'cancellation_compensation';
    v_amount := least(greatest(coalesce((cx->>'before_pickup_min_cents')::int, 0), v_travel), coalesce(r.courier_pay_cents, v_acc.guaranteed_pay_cents));
  else                                                                         -- after_arrival, guarantee lost
    v_covered := 'cancellation_compensation';
    v_amount := coalesce((cx->>'after_arrival_fee_cents')::int, 0) + v_travel + v_wait_pay;
  end if;
  v_components := jsonb_build_object('pickup_miles', v_pickup, 'pickup_travel_cents', v_travel, 'waited_minutes_beyond_included', v_waited,
    'waiting_cents', v_wait_pay, 'arrived_at', v_arrived, 'route_guarantee_cents', coalesce(r.courier_pay_cents, v_acc.guaranteed_pay_cents),
    'accepted_at', v_acc.responded_at, 'tips_included', false);
  if v_amount > 0 then
    v_entry := app_private.post_entry('wf15:' || p_key, 'courier_accrual', p_order,
      format('courier compensation: %s (%s)', replace(p_cause, '_', ' '), replace(p_phase, '_', ' ')), jsonb_build_array(
        jsonb_build_object('account', '5000', 'amount_cents', v_amount, 'courier_user_id', p_courier),
        jsonb_build_object('account', '2000', 'amount_cents', -v_amount, 'courier_user_id', p_courier)));
  end if;
  insert into public.courier_cancellation_compensation (assessment_key, order_id, route_id, courier_user_id, cause, phase, amount_cents,
    covered_by, components, policy_version, entry_id)
  values (p_key, p_order, p_route, p_courier, p_cause, p_phase, v_amount, v_covered, v_components, pol.version, v_entry)
  returning * into v_row;
  perform app_private.emit('courier.compensation_assessed', null, coalesce(p_order, p_route)::text, jsonb_build_object(
    'assessment', v_row.id, 'route', p_route, 'courier', p_courier, 'cause', p_cause, 'phase', p_phase, 'amount_cents', v_amount,
    'covered_by', v_covered, 'policy_version', pol.version));
  return v_row;
end; $$;
revoke all on function app_private.assess_courier_compensation(text, text, uuid, uuid, uuid, text) from public;

-- The last active order on a committed route is cancelled: the route ends as cancelled (not "completed" by route progress,
-- which fires after this trigger) and the courier's capacity is released. Compensation is assessed from the order event.
create or replace function app_private.on_order_cancelled_route() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r public.routes;
begin
  select * into r from public.routes where id = new.route_id for update;
  if not found or r.courier_user_id is null or r.status not in ('assigned','in_progress') then return null; end if;
  if not exists (select 1 from public.delivery_orders o where o.route_id = r.id and o.status <> 'cancelled') then
    update public.routes set status = 'cancelled', version = version + 1 where id = r.id;
    delete from public.capacity_reservations where route_id = r.id;
    perform app_private.audit(app_private.platform_org_id(), 'route.cancelled', 'route', r.id::text, null,
      jsonb_build_object('reason', 'every order on the route was cancelled', 'courier', r.courier_user_id));
    perform app_private.emit('route.cancelled', null, r.id::text, jsonb_build_object('courier', r.courier_user_id, 'reason', 'all orders cancelled'));
  end if;
  return null;
end; $$;
create trigger delivery_orders_cancel_route after update of status on public.delivery_orders
  for each row when (new.status = 'cancelled' and old.status is distinct from 'cancelled' and new.route_id is not null)
  execute function app_private.on_order_cancelled_route();

-- Subscribed to the order's own event stream (after the workflow signal, so WF15 records the assessment step):
--   cancelled while a courier held the route -> before_pickup / after_arrival
--   return_required (failed after pickup, custody kept) -> after_pickup, covered by attempt + return pay
create or replace function app_private.on_order_event_compensation() returns trigger
language plpgsql security definer set search_path = '' as $$
declare o public.delivery_orders; r public.routes; v_phase text; v_accepted timestamptz;
begin
  select * into o from public.delivery_orders where id = new.order_id;
  select * into r from public.routes where id = o.route_id;
  if not found or r.courier_user_id is null then return null; end if;
  if new.to_status = 'cancelled' then
    if r.status not in ('assigned','in_progress','cancelled') then return null; end if;
    select max(f.responded_at) into v_accepted from public.route_offers f where f.route_id = r.id and f.courier_user_id = r.courier_user_id and f.status = 'accepted';
    v_phase := case when new.from_status = 'arrived_pickup'
                      or exists (select 1 from public.route_stops s where s.route_id = r.id and s.order_id = o.id and s.kind = 'pickup' and s.arrived_at is not null)
                      or (new.from_status = 'on_hold' and exists (select 1 from public.order_events e where e.order_id = o.id and e.to_status = 'arrived_pickup'
                            and e.created_at >= coalesce(v_accepted, '-infinity'::timestamptz)))
                    then 'after_arrival' else 'before_pickup' end;
    perform app_private.assess_courier_compensation('cancel:' || o.id || ':' || r.id || ':' || r.courier_user_id, 'order_cancelled',
      r.id, r.courier_user_id, o.id, v_phase);
  else
    perform app_private.assess_courier_compensation('return:' || o.id || ':' || r.id || ':' || r.courier_user_id, 'order_returned',
      r.id, r.courier_user_id, o.id, 'after_pickup');
  end if;
  return null;
end; $$;
create trigger order_events_zz_courier_compensation after insert on public.order_events
  for each row when (new.to_status in ('cancelled','return_required')) execute function app_private.on_order_event_compensation();

-- Pre-existing defect found by B74 tests: unassigning a route forced every stop's order back to "planned", including orders
-- already cancelled on it, so reassigning or releasing a route with a cancelled order failed. Cancelled orders stay cancelled.
create or replace function app_private.unassign_route(p_route uuid, p_source text, p_reason text, p_event text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid;
begin
  delete from public.capacity_reservations where route_id = p_route;
  update public.route_offers set status = 'withdrawn', responded_at = now() where route_id = p_route and status = 'accepted';
  update public.routes set status = 'planned', courier_user_id = null, courier_pay_cents = null, version = version + 1 where id = p_route;
  for v_order in select distinct s.order_id from public.route_stops s join public.delivery_orders o on o.id = s.order_id
                  where s.route_id = p_route and o.status <> 'cancelled' loop
    perform app_private.force_order_status(v_order, 'planned', p_source, p_reason, null, p_event);
  end loop;
end; $$;
revoke all on function app_private.unassign_route(uuid, text, text, text) from public;

-- Same defect in the other route-wide status propagations (offer, reopen, accept): cancelled orders are skipped.
create or replace function public.create_route_offer(p_route uuid, p_courier uuid, p_pay int, p_expires_minutes int default 10)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_r public.routes; v_econ jsonb; v_inel text[]; v_id uuid; v_order uuid; comp jsonb := (public.active_policy('courier_compensation')).params;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  perform app_private.require(app_private.setting('dispatch_mode') = '"simulation"', 'live dispatch is disabled pending certification', '55000');
  perform app_private.require(p_expires_minutes between 1 and 120, 'offer expiry must be 1..120 minutes', '22023');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found and v_r.status in ('planned','offered'), 'route is not open for offers', '22023');
  v_inel := app_private.courier_ineligibility(p_courier, v_r.planned_start);
  perform app_private.require(cardinality(v_inel) = 0, 'courier not eligible: ' || array_to_string(v_inel, '; '), '22023');
  v_econ := app_private.offer_economics(p_route, p_courier, p_pay);
  perform app_private.require((v_econ->>'ok')::boolean,
    'offer fails economic constraints: ' || (select string_agg(x, '; ') from jsonb_array_elements_text(v_econ->'reasons') x), '22023');
  insert into public.route_offers (route_id, courier_user_id, guaranteed_pay_cents, economics, disclosure, expires_at, created_by)
  values (p_route, p_courier, p_pay, v_econ, jsonb_build_object(
      'guaranteed_pay_cents', p_pay, 'tips_additional', true,
      'total_miles', v_econ->'metrics'->'total_miles', 'pickup_miles', v_econ->'metrics'->'pickup_miles',
      'stops', (select count(*) from public.route_stops where route_id = p_route),
      'est_minutes', v_econ->'metrics'->'est_minutes', 'est_gross_hourly_cents', v_econ->'metrics'->'est_gross_hourly_cents',
      'pickup_zones', (select jsonb_agg(distinct postal_code) from public.route_stops where route_id = p_route and kind = 'pickup'),
      'dropoff_zones', (select jsonb_agg(distinct postal_code) from public.route_stops where route_id = p_route and kind = 'dropoff'),
      'package_requirements', jsonb_build_object('parcels', v_econ->'metrics'->'parcels', 'weight_grams', v_econ->'metrics'->'weight_grams',
        'categories', (select jsonb_agg(distinct o.service_category) from public.delivery_orders o where o.route_id = p_route)),
      'max_expected_wait_minutes', comp->'max_expected_wait_minutes', 'planned_start', v_r.planned_start,
      'distance_source', v_r.distance_source, 'rejecting_has_no_penalty', true),
    now() + make_interval(mins => p_expires_minutes), app_private.actor_id())
  returning id into v_id;
  if v_r.status = 'planned' then
    update public.routes set status = 'offered' where id = p_route;
    for v_order in select distinct s.order_id from public.route_stops s join public.delivery_orders o on o.id = s.order_id
                    where s.route_id = p_route and o.status <> 'cancelled' loop
      perform app_private.force_order_status(v_order, 'offered', 'system', 'route offered');
    end loop;
  end if;
  perform app_private.emit('offer.created', null, v_id::text, jsonb_build_object('courier', p_courier, 'route', p_route, 'simulated', true));
  return v_id;
exception when unique_violation then
  raise exception 'courier already has an open offer for this route' using errcode = '23505';
end; $$;

create or replace function app_private.reopen_route_if_unoffered(p_route uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid;
begin
  if not exists (select 1 from public.route_offers where route_id = p_route and status = 'open')
     and (select status from public.routes where id = p_route) = 'offered' then
    update public.routes set status = 'planned' where id = p_route;
    for v_order in select distinct s.order_id from public.route_stops s join public.delivery_orders o on o.id = s.order_id
                    where s.route_id = p_route and o.status <> 'cancelled' loop
      perform app_private.force_order_status(v_order, 'planned', 'system', p_reason);
    end loop;
  end if;
end; $$;

create or replace function public.accept_offer(p_offer uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_off public.route_offers; v_r public.routes; v_uid uuid := (select auth.uid()); v_order uuid; v_inel text[]; v_econ jsonb;
begin
  select * into v_off from public.route_offers where id = p_offer;
  perform app_private.require(found and v_off.courier_user_id = v_uid, 'offer not found', 'P0002');
  select * into v_r from public.routes where id = v_off.route_id for update;          -- serializes competing acceptances
  select * into v_off from public.route_offers where id = p_offer for update;
  perform app_private.require(v_off.status = 'open', format('offer is %s', v_off.status), '22023');
  if v_off.expires_at <= now() then
    update public.route_offers set status = 'expired' where id = p_offer;
    perform app_private.reopen_route_if_unoffered(v_r.id, 'offers expired');
    return null;                                                                       -- caller reads offer status
  end if;
  perform app_private.require(v_r.status = 'offered', 'route no longer available', '22023');
  v_inel := app_private.courier_ineligibility(v_uid);
  perform app_private.require(cardinality(v_inel) = 0, 'courier not eligible: ' || array_to_string(v_inel, '; '));
  -- B61: the offer's guaranteed pay must still clear every floor (and the contribution minimum) at acceptance
  v_econ := app_private.offer_economics(v_r.id, v_uid, v_off.guaranteed_pay_cents);
  if not (v_econ->>'ok')::boolean then
    update public.route_offers set status = 'withdrawn', responded_at = now(), acceptance_economics = v_econ,
           reject_reason = left('economics changed before acceptance: ' || (select string_agg(x, '; ') from jsonb_array_elements_text(v_econ->'reasons') x), 500)
     where id = p_offer;
    perform app_private.reopen_route_if_unoffered(v_r.id, 'offer withdrawn: economics changed');
    perform app_private.emit('offer.withdrawn', null, v_r.id::text,
      jsonb_build_object('offer', p_offer, 'courier', v_uid, 'reasons', v_econ->'reasons'));
    return null;                                                                       -- caller reads offer status
  end if;
  begin
    insert into public.capacity_reservations (courier_user_id, route_id, during)
    values (v_uid, v_r.id, tstzrange(v_r.planned_start, v_r.planned_start + make_interval(mins => v_r.est_minutes)));
  exception when exclusion_violation then
    raise exception 'you are already committed to another route in this window' using errcode = '23P01';
  end;
  update public.route_offers set status = 'accepted', responded_at = now(), acceptance_economics = v_econ where id = p_offer;
  update public.route_offers set status = 'withdrawn', responded_at = now() where route_id = v_r.id and status = 'open';
  update public.routes set status = 'assigned', courier_user_id = v_uid, courier_pay_cents = v_off.guaranteed_pay_cents, version = version + 1
   where id = v_r.id;
  for v_order in select distinct s.order_id from public.route_stops s join public.delivery_orders o on o.id = s.order_id
                    where s.route_id = v_r.id and o.status <> 'cancelled' loop
    perform app_private.force_order_status(v_order, 'assigned', 'courier', 'offer accepted', jsonb_build_object('offer_id', p_offer));
  end loop;
  perform app_private.audit(app_private.platform_org_id(), 'offer.accepted', 'route_offer', p_offer::text);
  perform app_private.emit('route.assigned', null, v_r.id::text, jsonb_build_object('courier', v_uid, 'pay_cents', v_off.guaranteed_pay_cents));
  return v_r.id;
end; $$;

-- Operations reassignment of an accepted, not-started route: the first courier is compensated for travel begun (L26).
-- A courier releasing a route themselves is not penalized and not compensated.
create or replace function public.reassign_route(p_route uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found and v_r.status = 'assigned', 'only assigned, not-started routes can be reassigned', '22023');
  perform app_private.assess_courier_compensation('reassign:' || p_route || ':' || v_r.courier_user_id || ':' || v_r.version, 'route_reassigned',
    p_route, v_r.courier_user_id, null, 'before_pickup');
  perform app_private.unassign_route(p_route, 'ops', p_reason, 'reassigned');
  perform app_private.audit(app_private.platform_org_id(), 'route.reassigned', 'route', p_route::text, null,
    jsonb_build_object('previous_courier', v_r.courier_user_id, 'reason', p_reason));
end; $$;

update public.workflow_steps set source = 'event', match_value = 'courier.compensation_assessed', automation = 'AUTOMATED_LOCAL',
       note = 'B74: cancellation trigger assesses the committed courier''s compensation under the active courier_compensation policy; posted once (assessment key + journal idempotency)'
 where definition_code = 'WF15' and step_key = 'compensation_assessment';

------------------------------------------------------------------------------------------------------------------------
-- 5. True earnings: engaged-hour, working-hour and available-hour measures, each separately (tips excluded)
------------------------------------------------------------------------------------------------------------------------
create or replace function public.courier_true_earnings(p_courier uuid, p_from timestamptz, p_to timestamptz) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v jsonb; v_accrued bigint; v_available int; v_tips bigint; v_comp bigint;
begin
  perform app_private.require(p_courier = (select auth.uid()) or (select auth.uid()) is null
    or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'not permitted', '42501');
  perform app_private.require(p_to > p_from and p_to - p_from <= interval '93 days', 'period must be positive and at most 93 days', '22023');
  select jsonb_build_object(
      'routes', count(*),
      'guaranteed_gross_cents', coalesce(sum((e->'measures'->>'guaranteed_pay_cents')::int), 0),
      'loaded_miles', coalesce(round(sum((e->'breakdown'->>'loaded_miles')::numeric), 2), 0),
      'pickup_miles', coalesce(round(sum((e->'breakdown'->>'pickup_travel_miles')::numeric), 2), 0),
      'between_stops_empty_miles', coalesce(round(sum((e->'breakdown'->>'between_stops_empty_miles')::numeric), 2), 0),
      'attributable_return_miles', coalesce(round(sum((e->'breakdown'->>'attributable_return_miles')::numeric), 2), 0),
      'merchant_wait_minutes', coalesce(sum((e->'breakdown'->>'merchant_wait_minutes')::int), 0),
      'delivery_service_minutes', coalesce(sum((e->'breakdown'->>'delivery_service_minutes')::int), 0),
      'vehicle_expenses_cents', coalesce(sum((e->'breakdown'->>'courier_expenses_cents')::int), 0),
      'engaged_minutes', coalesce(sum((e->'breakdown'->>'engaged_minutes')::int), 0),
      'working_minutes', coalesce(sum((e->'breakdown'->>'attributable_working_minutes')::int), 0))
    into v
    from (select o.acceptance_economics e from public.route_offers o
           where o.courier_user_id = p_courier and o.status = 'accepted' and o.responded_at >= p_from and o.responded_at < p_to
             and o.acceptance_economics ? 'breakdown') x;
  select coalesce(sum(l.amount_cents), 0) into v_accrued from public.journal_lines l join public.journal_entries j on j.id = l.entry_id
   where l.courier_user_id = p_courier and l.account_code = '5000' and j.posted_at >= p_from and j.posted_at < p_to;
  select coalesce(sum(l.amount_cents), 0) into v_comp from public.journal_lines l join public.journal_entries j on j.id = l.entry_id
   where l.courier_user_id = p_courier and l.account_code = '5000' and j.idempotency_key like 'wf15:%' and j.posted_at >= p_from and j.posted_at < p_to;
  select -coalesce(sum(l.amount_cents), 0) into v_tips from public.journal_lines l join public.journal_entries j on j.id = l.entry_id
   where l.courier_user_id = p_courier and l.account_code = '2300' and j.posted_at >= p_from and j.posted_at < p_to;
  select coalesce(sum(extract(epoch from (least(upper(a.during), p_to) - greatest(lower(a.during), p_from))) / 60), 0)::int into v_available
    from public.courier_availability a where a.courier_user_id = p_courier and a.during && tstzrange(p_from, p_to);
  return v || jsonb_build_object(
    'accrued_pay_cents', v_accrued, 'cancellation_compensation_cents', v_comp, 'tips_cents_excluded', v_tips,
    'available_minutes', v_available,
    'net_per_engaged_hour_cents', case when (v->>'engaged_minutes')::int > 0 then
        ((v->>'guaranteed_gross_cents')::int - (v->>'vehicle_expenses_cents')::int + 0) * 60 / ((v->>'engaged_minutes')::int) end,
    'net_per_working_hour_cents', case when (v->>'working_minutes')::int > 0 then
        ((v->>'guaranteed_gross_cents')::int - (v->>'vehicle_expenses_cents')::int) * 60 / ((v->>'working_minutes')::int) end,
    'earnings_per_available_hour_cents', case when v_available > 0 then
        (v_accrued - (v->>'vehicle_expenses_cents')::int) * 60 / v_available end,
    'definitions', jsonb_build_object(
      'engaged', 'pickup repositioning + route + expected merchant waiting (vehicle cost excludes the return)',
      'working', 'engaged + attributable return; expenses include the return',
      'available', 'accrued pay (incl. cancellation compensation) minus expenses, over availability windows; tips excluded'));
end; $$;
revoke all on function public.courier_true_earnings(uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.courier_true_earnings(uuid, timestamptz, timestamptz) to authenticated, service_role;
