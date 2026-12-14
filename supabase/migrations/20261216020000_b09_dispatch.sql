-- B09: dispatch. Offers carry full disclosure and must clear courier floors (computed in-database from
-- DB-measured distance) and platform contribution minimums. Acceptance is serialized per route and
-- protected by unique + exclusion constraints. Live dispatch is disabled: offers are simulated.

create table public.route_offers (
  id uuid primary key default gen_random_uuid(),
  route_id uuid not null references public.routes(id) on delete cascade,
  courier_user_id uuid not null references public.courier_profiles(user_id),
  status text not null default 'open' check (status in ('open','accepted','rejected','expired','withdrawn')),
  guaranteed_pay_cents int not null check (guaranteed_pay_cents > 0),
  economics jsonb not null,
  disclosure jsonb not null,
  simulated boolean not null default true,
  expires_at timestamptz not null,
  created_by uuid, created_at timestamptz not null default now(),
  responded_at timestamptz, reject_reason text
);
create unique index route_offers_one_accepted on public.route_offers(route_id) where status = 'accepted';
create unique index route_offers_one_open_per_courier on public.route_offers(route_id, courier_user_id) where status = 'open';
create index route_offers_courier_idx on public.route_offers(courier_user_id, status);
alter table public.route_offers enable row level security;
revoke all on public.route_offers from anon, authenticated;
grant select on public.route_offers to authenticated;
create policy route_offers_courier_read on public.route_offers for select to authenticated using (courier_user_id = (select auth.uid()));
create policy route_offers_ops_read on public.route_offers for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

-- Couriers see only orders on routes assigned to them (D-014).
create policy orders_courier_read on public.delivery_orders for select to authenticated
  using (exists (select 1 from public.routes r where r.id = delivery_orders.route_id and r.courier_user_id = (select auth.uid())));

create or replace function app_private.offer_economics(p_route uuid, p_courier uuid, p_pay int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare comp jsonb := (public.active_policy('courier_compensation')).params;
        pr jsonb := (public.active_policy('merchant_pricing')).params;
        r public.routes; c public.courier_profiles; s1 public.route_stops;
        v_pickup numeric; v_total numeric; v_minutes int; v_vcost int; v_net int; v_contrib int; v_min_contrib int;
        v_parcels int; v_weight int; v_reasons text[] := '{}'; v_pickup_known boolean;
begin
  select * into r from public.routes where id = p_route;
  select * into c from public.courier_profiles where user_id = p_courier;
  select * into s1 from public.route_stops where route_id = p_route order by seq limit 1;
  v_pickup_known := c.home_lat is not null and c.home_lng is not null;
  v_pickup := case when v_pickup_known then app_private.road_miles(c.home_lat, c.home_lng, s1.lat, s1.lng)
                   else (comp->>'max_unpaid_repositioning_miles')::numeric end;   -- conservative when position unknown
  v_total := r.total_miles + v_pickup;
  v_minutes := r.est_minutes + ceil(v_pickup / (pr->>'avg_speed_mph')::numeric * 60)::int;
  v_vcost := coalesce(c.vehicle_cost_cents_per_mile, (comp->>'default_vehicle_cost_cents_per_mile')::int);
  v_net := p_pay - round(v_total * v_vcost)::int;
  v_contrib := r.revenue_cents - p_pay - r.variable_costs_cents;
  v_min_contrib := greatest((comp->>'min_platform_contribution_cents')::int, (r.revenue_cents * (comp->>'min_platform_contribution_bps')::int / 10000));
  select coalesce(sum(o.package_count), 0), coalesce(sum(coalesce(o.weight_grams, 0)), 0) into v_parcels, v_weight
    from public.delivery_orders o where o.route_id = p_route;
  if p_pay < (comp->>'min_guaranteed_cents')::int then
    v_reasons := array_append(v_reasons, format('guaranteed pay %s below minimum %s cents', p_pay, comp->>'min_guaranteed_cents')); end if;
  if p_pay < ceil(v_total * (comp->>'min_cents_per_total_mile')::numeric) then
    v_reasons := array_append(v_reasons, format('pay %s cents for %s total miles is below %s cents per mile', p_pay, round(v_total, 2), comp->>'min_cents_per_total_mile')); end if;
  if v_net * 60 / greatest(v_minutes, 1) < (comp->>'min_est_net_hourly_cents')::int then
    v_reasons := array_append(v_reasons, format('estimated net %s cents/hour below minimum %s', v_net * 60 / greatest(v_minutes, 1), comp->>'min_est_net_hourly_cents')); end if;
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
      'est_gross_hourly_cents', p_pay * 60 / greatest(v_minutes, 1), 'est_net_hourly_cents', v_net * 60 / greatest(v_minutes, 1),
      'cents_per_total_mile', case when v_total > 0 then round(p_pay / v_total) end,
      'route_revenue_cents', r.revenue_cents, 'route_contribution_cents', v_contrib, 'min_contribution_cents', v_min_contrib,
      'distance_source', r.distance_source, 'parcels', v_parcels, 'weight_grams', v_weight));
end; $$;
revoke all on function app_private.offer_economics(uuid, uuid, int) from public;

create or replace function public.preview_offer_economics(p_route uuid, p_courier uuid, p_pay int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  return app_private.offer_economics(p_route, p_courier, p_pay);
end; $$;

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
    for v_order in select distinct order_id from public.route_stops where route_id = p_route loop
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
    for v_order in select distinct order_id from public.route_stops where route_id = p_route loop
      perform app_private.force_order_status(v_order, 'planned', 'system', p_reason);
    end loop;
  end if;
end; $$;
revoke all on function app_private.reopen_route_if_unoffered(uuid, text) from public;

create or replace function public.accept_offer(p_offer uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_off public.route_offers; v_r public.routes; v_uid uuid := (select auth.uid()); v_order uuid; v_inel text[];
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
  begin
    insert into public.capacity_reservations (courier_user_id, route_id, during)
    values (v_uid, v_r.id, tstzrange(v_r.planned_start, v_r.planned_start + make_interval(mins => v_r.est_minutes)));
  exception when exclusion_violation then
    raise exception 'you are already committed to another route in this window' using errcode = '23P01';
  end;
  update public.route_offers set status = 'accepted', responded_at = now() where id = p_offer;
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

-- Rejection is free: reason is recorded for planning insight, never used to rank or penalize.
create or replace function public.reject_offer(p_offer uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_off public.route_offers;
begin
  select * into v_off from public.route_offers where id = p_offer and courier_user_id = (select auth.uid());
  perform app_private.require(found, 'no open offer', '22023');
  perform 1 from public.routes where id = v_off.route_id for update;      -- same lock order as accept_offer
  select * into v_off from public.route_offers where id = p_offer for update;
  perform app_private.require(v_off.status = 'open', 'no open offer', '22023');
  update public.route_offers set status = 'rejected', responded_at = now(), reject_reason = left(trim(p_reason), 200) where id = p_offer;
  perform app_private.reopen_route_if_unoffered(v_off.route_id, 'offer rejected');
end; $$;

create or replace function public.expire_offers() returns int
language plpgsql security definer set search_path = '' as $$
declare v_route uuid; v_n int;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  with x as (update public.route_offers set status = 'expired' where status = 'open' and expires_at <= now() returning route_id)
  select count(*) into v_n from x;
  for v_route in select id from public.routes where status = 'offered' loop
    perform app_private.reopen_route_if_unoffered(v_route, 'offers expired');
  end loop;
  return v_n;
end; $$;

-- Courier withdraws before starting (or dispatcher reassigns): route returns to planning, capacity released.
create or replace function app_private.unassign_route(p_route uuid, p_source text, p_reason text, p_event text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid;
begin
  delete from public.capacity_reservations where route_id = p_route;
  update public.route_offers set status = 'withdrawn', responded_at = now() where route_id = p_route and status = 'accepted';
  update public.routes set status = 'planned', courier_user_id = null, courier_pay_cents = null, version = version + 1 where id = p_route;
  for v_order in select distinct order_id from public.route_stops where route_id = p_route loop
    perform app_private.force_order_status(v_order, 'planned', p_source, p_reason, null, p_event);
  end loop;
end; $$;
revoke all on function app_private.unassign_route(uuid, text, text, text) from public;

create or replace function public.courier_release_route(p_route uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes;
begin
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found and v_r.courier_user_id = (select auth.uid()), 'route not found', 'P0002');
  perform app_private.require(v_r.status = 'assigned', 'route already started; contact dispatch', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  perform app_private.unassign_route(p_route, 'courier', p_reason, 'courier_cancelled');
end; $$;

create or replace function public.reassign_route(p_route uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found and v_r.status = 'assigned', 'only assigned, not-started routes can be reassigned', '22023');
  perform app_private.unassign_route(p_route, 'ops', p_reason, 'reassigned');
  perform app_private.audit(app_private.platform_org_id(), 'route.reassigned', 'route', p_route::text, null,
    jsonb_build_object('previous_courier', v_r.courier_user_id, 'reason', p_reason));
end; $$;

-- Courier scope on orders: only while assigned to the route and eligible.
create or replace function app_private.order_actor_scopes(p_order public.delivery_orders) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare v text[] := '{}';
begin
  if (select auth.uid()) is null then return array['system','ops']; end if;
  if not app_private.current_user_active() then return v; end if;
  if app_private.has_org_role(p_order.organization_id, array['owner','admin','dispatcher']) then v := array_append(v, 'merchant'); end if;
  if p_order.customer_user_id = (select auth.uid()) then v := array_append(v, 'customer'); end if;
  if app_private.is_platform_role(array['owner','admin','dispatcher']) then v := array_append(v, 'ops'); end if;
  if exists (select 1 from public.routes r where r.id = p_order.route_id and r.courier_user_id = (select auth.uid())
             and r.status in ('assigned','in_progress')) and app_private.courier_eligible((select auth.uid())) then
    v := array_append(v, 'courier');
  end if;
  return v;
end; $$;

-- Route progress follows its orders.
create or replace function app_private.sync_route_progress() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.route_id is null or new.status = old.status then return null; end if;
  if new.status = 'arrived_pickup' then
    update public.routes set status = 'in_progress' where id = new.route_id and status = 'assigned';
  end if;
  if not exists (select 1 from public.delivery_orders o where o.route_id = new.route_id
                 and o.status not in ('delivered','settlement_pending','settled','closed','cancelled','failed','return_required','returned'))
     and exists (select 1 from public.routes where id = new.route_id and status = 'in_progress') then
    update public.routes set status = 'completed' where id = new.route_id;
    update public.capacity_reservations set during = tstzrange(lower(during), greatest(lower(during) + interval '1 minute', now()))
     where route_id = new.route_id;
  end if;
  return null;
end; $$;
create trigger delivery_orders_route_progress after update of status on public.delivery_orders
  for each row execute function app_private.sync_route_progress();

do $$
declare f text;
begin
  foreach f in array array['public.preview_offer_economics(uuid,uuid,int)', 'public.create_route_offer(uuid,uuid,int,int)',
    'public.accept_offer(uuid)', 'public.reject_offer(uuid,text)', 'public.expire_offers()', 'public.courier_release_route(uuid,text)',
    'public.reassign_route(uuid,text)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
