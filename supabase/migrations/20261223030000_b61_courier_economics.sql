-- B61: courier economics enforced by the database at every decision point it owns, not only at offer creation.
--
-- Before B61:
--   * record_quote trusted the pricing service's courier pay (no floor re-check in the database);
--   * offer floors used the planner-supplied est_minutes, so an understated duration inflated estimated net per hour;
--   * parking and tolls were not representable, so net pay could not subtract them;
--   * accept_offer did not re-check economics, so an offer created under an older (weaker) policy, or before an order on the
--     route was cancelled, could be accepted unchanged;
--   * cancelling an order on an assigned route silently left the platform below its contribution minimum.
--
-- Formula (unchanged in intent, now complete): estimated courier net per engaged hour =
--   (guaranteed pay − vehicle cost × (pickup + route miles) − parking − tolls) ÷ engaged hours. Tips are never included.
-- Engaged time = max(planner minutes, DB drive-time + service floor) + pickup repositioning travel.
-- Return travel after the last stop is reported as a non-binding KPI (total working time), never mixed into the policy measure.
-- Courier floors are never lowered: guaranteed pay on an assigned route is never reduced by a material change.

------------------------------------------------------------------------------------------------------------------------
-- Offer economics (same signature; create_route_offer, preview_offer_economics and accept_offer use it)
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.offer_economics(p_route uuid, p_courier uuid, p_pay int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare comp jsonb := (public.active_policy('courier_compensation')).params;
        pr jsonb := (public.active_policy('merchant_pricing')).params;
        r public.routes; c public.courier_profiles; s1 public.route_stops; sn public.route_stops;
        v_speed numeric; v_service numeric; v_stops int;
        v_pickup numeric; v_return numeric; v_total numeric; v_route_floor int; v_route_min int; v_minutes int; v_working int;
        v_vcost int; v_vehicle int; v_parking int; v_tolls int; v_expenses int; v_net int; v_contrib int; v_min_contrib int;
        v_parcels int; v_weight int; v_reasons text[] := '{}'; v_pickup_known boolean; v_net_hourly int;
begin
  select * into r from public.routes where id = p_route;
  select * into c from public.courier_profiles where user_id = p_courier;
  select * into s1 from public.route_stops where route_id = p_route order by seq limit 1;
  select * into sn from public.route_stops where route_id = p_route order by seq desc limit 1;
  select count(*) into v_stops from public.route_stops where route_id = p_route;
  v_speed := (pr->>'avg_speed_mph')::numeric;
  v_service := coalesce((pr->>'service_minutes_per_stop')::numeric, 0);
  v_pickup_known := c.home_lat is not null and c.home_lng is not null;
  v_pickup := case when v_pickup_known then app_private.road_miles(c.home_lat, c.home_lng, s1.lat, s1.lng)
                   else (comp->>'max_unpaid_repositioning_miles')::numeric end;   -- conservative when position unknown
  v_return := case when v_pickup_known and sn.lat is not null then app_private.road_miles(sn.lat, sn.lng, c.home_lat, c.home_lng) end;
  v_total := r.total_miles + v_pickup;
  -- B61: the planner's duration cannot be shorter than DB-measured drive time plus per-stop service time
  v_route_floor := ceil(r.total_miles / v_speed * 60 + v_stops * v_service)::int;
  v_route_min := greatest(r.est_minutes, v_route_floor);
  v_minutes := v_route_min + ceil(v_pickup / v_speed * 60)::int;
  v_working := v_minutes + coalesce(ceil(v_return / v_speed * 60)::int, 0);
  v_vcost := coalesce(c.vehicle_cost_cents_per_mile, (comp->>'default_vehicle_cost_cents_per_mile')::int);
  v_vehicle := round(v_total * v_vcost)::int;
  v_parking := greatest(coalesce((r.plan->'courier_expenses'->>'parking_cents')::int, 0), 0);
  v_tolls := greatest(coalesce((r.plan->'courier_expenses'->>'toll_cents')::int, 0), 0);
  v_expenses := v_vehicle + v_parking + v_tolls;
  v_net := p_pay - v_expenses;
  v_net_hourly := v_net * 60 / greatest(v_minutes, 1);
  v_contrib := r.revenue_cents - p_pay - r.variable_costs_cents;
  v_min_contrib := greatest((comp->>'min_platform_contribution_cents')::int, (r.revenue_cents * (comp->>'min_platform_contribution_bps')::int / 10000));
  select coalesce(sum(o.package_count), 0), coalesce(sum(coalesce(o.weight_grams, 0)), 0) into v_parcels, v_weight
    from public.delivery_orders o where o.route_id = p_route and o.status <> 'cancelled';
  if p_pay < (comp->>'min_guaranteed_cents')::int then
    v_reasons := array_append(v_reasons, format('guaranteed pay %s below minimum %s cents', p_pay, comp->>'min_guaranteed_cents')); end if;
  if p_pay < ceil(v_total * (comp->>'min_cents_per_total_mile')::numeric) then
    v_reasons := array_append(v_reasons, format('pay %s cents for %s total miles is below %s cents per mile', p_pay, round(v_total, 2), comp->>'min_cents_per_total_mile')); end if;
  if v_net_hourly < (comp->>'min_est_net_hourly_cents')::int then
    v_reasons := array_append(v_reasons, format('estimated net %s cents/hour below minimum %s', v_net_hourly, comp->>'min_est_net_hourly_cents')); end if;
  if v_pickup > (comp->>'max_unpaid_repositioning_miles')::numeric and v_pickup_known then
    v_reasons := array_append(v_reasons, format('pickup repositioning %s miles exceeds %s', round(v_pickup, 2), comp->>'max_unpaid_repositioning_miles')); end if;
  if v_contrib < v_min_contrib then
    v_reasons := array_append(v_reasons, format('route contribution %s cents below minimum %s', v_contrib, v_min_contrib)); end if;
  if v_parcels > c.capacity_parcels or v_weight > c.max_weight_grams then
    v_reasons := array_append(v_reasons, 'route exceeds vehicle capacity'); end if;
  return jsonb_build_object('ok', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons),
    'policy_version', (public.active_policy('courier_compensation')).version,
    'metrics', jsonb_build_object('guaranteed_pay_cents', p_pay, 'route_miles', r.total_miles, 'pickup_miles', round(v_pickup, 2),
      'pickup_position_known', v_pickup_known, 'total_miles', round(v_total, 2), 'est_minutes', v_minutes,
      'vehicle_cost_cents_per_mile', v_vcost, 'est_net_cents', v_net,
      'est_gross_hourly_cents', p_pay * 60 / greatest(v_minutes, 1), 'est_net_hourly_cents', v_net_hourly,
      'cents_per_total_mile', case when v_total > 0 then round(p_pay / v_total) end,
      'route_revenue_cents', r.revenue_cents, 'route_contribution_cents', v_contrib, 'min_contribution_cents', v_min_contrib,
      'distance_source', r.distance_source, 'parcels', v_parcels, 'weight_grams', v_weight),
    -- B61: every component, and which measure is binding. KPIs below are measurements only, never policy inputs.
    'breakdown', jsonb_build_object(
      'planner_route_minutes', r.est_minutes, 'db_route_minutes_floor', v_route_floor, 'route_minutes_used', v_route_min,
      'stops', v_stops, 'service_minutes_per_stop', v_service,
      'pickup_travel_minutes', ceil(v_pickup / v_speed * 60)::int, 'pickup_travel_miles', round(v_pickup, 2),
      'route_miles_loaded_and_between_stops', r.total_miles,
      'return_miles', round(v_return, 2), 'return_position_known', v_return is not null,
      'vehicle_cost_cents', v_vehicle, 'parking_cents', v_parking, 'toll_cents', v_tolls, 'courier_expenses_cents', v_expenses,
      'engaged_minutes', v_minutes, 'total_working_minutes', v_working),
    'measures', jsonb_build_object(
      'binding', 'est_net_per_engaged_hour',
      'guaranteed_pay_cents', p_pay, 'tips_included', false,
      'gross_per_engaged_hour_cents', p_pay * 60 / greatest(v_minutes, 1),
      'est_net_cents', v_net, 'est_net_per_engaged_hour_cents', v_net_hourly,
      'est_net_per_working_hour_cents_kpi', (v_net - coalesce(round(v_return * v_vcost)::int, 0)) * 60 / greatest(v_working, 1)));
end; $$;
revoke all on function app_private.offer_economics(uuid, uuid, int) from public;

------------------------------------------------------------------------------------------------------------------------
-- Quote: the database re-checks the courier floors instead of trusting the pricing service
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.quote_courier_floor_reasons(p_order public.delivery_orders, p_quote jsonb) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare comp jsonb := (public.active_policy('courier_compensation')).params;
        pr jsonb := (public.active_policy('merchant_pricing')).params;
        m jsonb := p_quote->'breakdown'->'metrics'; v_pay int := (p_quote->>'courier_pay_cents')::int;
        v_db_loaded numeric; v_loaded numeric; v_total numeric; v_minutes int; v_floor_min int; v_vcost int; v_net_hourly int;
        v_reasons text[] := '{}';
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
  return v_reasons;
end; $$;
revoke all on function app_private.quote_courier_floor_reasons(public.delivery_orders, jsonb) from public;

create or replace function public.record_quote(p_order_id uuid, p_expected_version int, p_quote jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_id uuid; v_floor text[];
begin
  perform app_private.require((select auth.uid()) is null, 'quotes are recorded by the pricing service only');
  select * into v_o from public.delivery_orders where id = p_order_id for update;
  perform app_private.require(found, 'order not found', 'P0002');
  perform app_private.require(v_o.version = p_expected_version, 'version conflict', '40001');
  perform app_private.require(v_o.status = 'draft', format('cannot quote an order in status %s', v_o.status), '22023');
  perform app_private.require(p_quote->>'pricing_version' = (public.active_policy('merchant_pricing')).version
    and p_quote->>'compensation_version' = (public.active_policy('courier_compensation')).version, 'quote computed with inactive policy', '22023');
  -- B61: a quote whose courier pay misses a floor is refused outright (the engine always tops up; a miss is a defect or tampering)
  v_floor := app_private.quote_courier_floor_reasons(v_o, p_quote);
  perform app_private.require(cardinality(v_floor) = 0, 'quote violates courier floors: ' || array_to_string(v_floor, '; '), '22023');
  insert into public.order_quotes (order_id, organization_id, pricing_version, compensation_version, inputs, breakdown, price_cents,
    courier_pay_cents, variable_costs_cents, contribution_cents, distance_source, economically_viable, valid_until, created_by)
  values (v_o.id, v_o.organization_id, p_quote->>'pricing_version', p_quote->>'compensation_version', p_quote->'inputs', p_quote->'breakdown',
    (p_quote->>'price_cents')::int, (p_quote->>'courier_pay_cents')::int, (p_quote->>'variable_costs_cents')::int,
    (p_quote->>'contribution_cents')::int, p_quote->>'distance_source', (p_quote->>'economically_viable')::boolean,
    now() + interval '30 minutes', app_private.actor_id())
  returning id into v_id;
  update public.delivery_orders set current_quote_id = v_id, quoted_price_cents = (p_quote->>'price_cents')::int,
    status = 'quoted', version = version + 1 where id = p_order_id;
  perform app_private.record_order_event(v_o, 'draft', 'quoted', 'status_changed', 'system', null, null,
    jsonb_build_object('quote_id', v_id, 'price_cents', (p_quote->>'price_cents')::int,
                       'economically_viable', (p_quote->>'economically_viable')::boolean));
  return v_id;
end; $$;
revoke all on function public.record_quote(uuid, int, jsonb) from public, anon, authenticated;
grant execute on function public.record_quote(uuid, int, jsonb) to service_role;

------------------------------------------------------------------------------------------------------------------------
-- Acceptance: re-check under the policy active now. A failing offer is withdrawn (visible, evented), never accepted.
------------------------------------------------------------------------------------------------------------------------
alter table public.route_offers add column acceptance_economics jsonb;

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
  for v_order in select distinct order_id from public.route_stops where route_id = v_r.id loop
    perform app_private.force_order_status(v_order, 'assigned', 'courier', 'offer accepted', jsonb_build_object('offer_id', p_offer));
  end loop;
  perform app_private.audit(app_private.platform_org_id(), 'offer.accepted', 'route_offer', p_offer::text);
  perform app_private.emit('route.assigned', null, v_r.id::text, jsonb_build_object('courier', v_uid, 'pay_cents', v_off.guaranteed_pay_cents));
  return v_r.id;
end; $$;

------------------------------------------------------------------------------------------------------------------------
-- Material change on a committed route: guaranteed pay is never reduced and custody is never abandoned; a contribution
-- shortfall is surfaced for intervention (GUARDIAN + workflow) instead of being silently absorbed.
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.route_material_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r public.routes; comp jsonb := (public.active_policy('courier_compensation')).params; v_rev int; v_contrib int; v_min int; v_detail jsonb;
begin
  select * into r from public.routes where id = new.route_id for update;
  if not found or r.status not in ('assigned','in_progress') or r.courier_pay_cents is null then return null; end if;
  select coalesce(sum(o.quoted_price_cents), 0) into v_rev from public.delivery_orders o where o.route_id = r.id and o.status <> 'cancelled';
  v_contrib := v_rev - r.courier_pay_cents - r.variable_costs_cents;
  v_min := greatest((comp->>'min_platform_contribution_cents')::int, (v_rev * (comp->>'min_platform_contribution_bps')::int / 10000));
  v_detail := coalesce(r.economic_detail, '{}') || jsonb_build_object('material_change', jsonb_build_object(
    'order', new.id, 'change', 'order_cancelled', 'live_revenue_cents', v_rev, 'courier_pay_cents', r.courier_pay_cents,
    'courier_pay_protected', true, 'contribution_cents', v_contrib, 'min_contribution_cents', v_min, 'checked_at', now()));
  update public.routes set revenue_cents = v_rev, economic_detail = v_detail where id = r.id;   -- courier_pay_cents untouched
  if v_contrib < v_min then
    perform app_private.emit('route.contribution_shortfall', null, r.id::text, jsonb_build_object(
      'order', new.id, 'contribution_cents', v_contrib, 'min_contribution_cents', v_min, 'courier_pay_cents', r.courier_pay_cents,
      'action', 'route continues; courier pay and custody obligations unchanged; review pricing or consolidation'));
  end if;
  return null;
end; $$;
create trigger delivery_orders_route_material_change after update of status on public.delivery_orders
  for each row when (new.status = 'cancelled' and old.status is distinct from 'cancelled' and new.route_id is not null)
  execute function app_private.route_material_change();

-- GUARDIAN reviews contribution shortfalls (granted here, audited, like B64).
update public.agent_definitions set triggers = array(select distinct t from unnest(triggers || array['route.contribution_shortfall']) t order by t),
       updated_at = now() where code = 'GUARDIAN';
select app_private.audit(null, 'agent.subscriptions_granted', 'agent', code, null,
                         jsonb_build_object('triggers', triggers, 'migration', '20261223030000_b61'))
  from public.agent_definitions where code = 'GUARDIAN';
