-- B08: route plans. Plans are computed by the TS optimizer (src/domains/routing) and persisted through a
-- service-only RPC that re-validates precedence, territory, status and recomputes approximate distance in
-- the database so economic floors (B09) never depend on client-declared mileage.

create or replace function app_private.haversine_miles(lat1 numeric, lng1 numeric, lat2 numeric, lng2 numeric) returns numeric
language sql immutable set search_path = '' as $$
  select (2 * 3958.7613 * asin(sqrt(
    power(sin(radians((lat2 - lat1)::float8) / 2), 2) +
    cos(radians(lat1::float8)) * cos(radians(lat2::float8)) * power(sin(radians((lng2 - lng1)::float8) / 2), 2))))::numeric
$$;
create or replace function app_private.road_miles(lat1 numeric, lng1 numeric, lat2 numeric, lng2 numeric) returns numeric
language sql stable security definer set search_path = '' as $$
  select round(app_private.haversine_miles(lat1, lng1, lat2, lng2)
    * coalesce(((public.active_policy('merchant_pricing')).params->>'detour_factor_bps')::numeric, 13000) / 10000, 3)
$$;

create table public.routes (
  id uuid primary key default gen_random_uuid(),
  territory_id uuid not null references public.territories(id),
  status text not null default 'planned' check (status in ('planned','offered','assigned','in_progress','completed','cancelled')),
  planned_start timestamptz not null,
  est_minutes int not null check (est_minutes between 1 and 720),
  total_miles numeric(8,2) not null check (total_miles >= 0),     -- first pickup -> last drop (DB-computed, approximate)
  declared_miles numeric(8,2),                                    -- optimizer / provider figure
  distance_source text not null check (distance_source in ('approximate','simulated','provider')),
  revenue_cents int not null check (revenue_cents >= 0),
  variable_costs_cents int not null default 0 check (variable_costs_cents >= 0),
  target_courier_pay_cents int not null check (target_courier_pay_cents >= 0),
  plan jsonb not null default '{}',                               -- explanation, alternatives, scores
  courier_user_id uuid references auth.users(id),
  courier_pay_cents int,
  version int not null default 1,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check ((status in ('assigned','in_progress','completed')) = (courier_user_id is not null) or status = 'cancelled')
);
create index routes_status_idx on public.routes(status, planned_start);
create index routes_courier_idx on public.routes(courier_user_id) where courier_user_id is not null;
create trigger routes_touch before update on public.routes for each row execute function app_private.touch_updated_at();

create table public.route_stops (
  route_id uuid not null references public.routes(id) on delete cascade,
  seq int not null check (seq >= 1),
  order_id uuid not null references public.delivery_orders(id),
  kind text not null check (kind in ('pickup','dropoff')),
  address text not null, postal_code text, lat numeric(9,6) not null, lng numeric(9,6) not null,
  planned_eta timestamptz, arrived_at timestamptz, completed_at timestamptz,
  primary key (route_id, seq), unique (route_id, order_id, kind)
);
alter table public.delivery_orders add constraint delivery_orders_route_fk foreign key (route_id) references public.routes(id);
alter table public.capacity_reservations add constraint capacity_reservations_route_fk foreign key (route_id) references public.routes(id) on delete cascade;

alter table public.routes enable row level security;
alter table public.route_stops enable row level security;
revoke all on public.routes, public.route_stops from anon, authenticated;
grant select on public.routes, public.route_stops to authenticated;
create policy routes_ops_read on public.routes for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy routes_courier_read on public.routes for select to authenticated using (routes.courier_user_id = (select auth.uid()));
create policy route_stops_read on public.route_stops for select to authenticated
  using (exists (select 1 from public.routes r where r.id = route_stops.route_id));

-- Internal: apply a state-machine-valid transition without actor-scope checks (authoritative engine paths only).
create or replace function app_private.force_order_status(p_order_id uuid, p_to text, p_source text, p_reason text, p_detail jsonb default null,
  p_event text default 'status_changed')
returns void language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders;
begin
  select * into v_o from public.delivery_orders where id = p_order_id for update;
  perform app_private.require(exists (select 1 from app_private.order_transitions where from_status = v_o.status and to_status = p_to),
    format('invalid transition %s -> %s for order %s', v_o.status, p_to, p_order_id), '22023');
  perform app_private.order_transition_guard(v_o, p_to);
  update public.delivery_orders set status = p_to, version = version + 1 where id = p_order_id;
  perform app_private.record_order_event(v_o, v_o.status, p_to, p_event, p_source, p_reason, null, p_detail);
end; $$;
revoke all on function app_private.force_order_status(uuid, text, text, text, jsonb, text) from public;

create or replace function public.create_route_plan(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_route uuid := gen_random_uuid(); v_stop jsonb; v_seq int := 0; v_o public.delivery_orders; v_terr uuid;
        v_prev_lat numeric; v_prev_lng numeric; v_miles numeric := 0; v_revenue int := 0; v_orders uuid[];
begin
  perform app_private.require((select auth.uid()) is null, 'route plans are recorded by the planning service only');
  select array_agg(distinct (s->>'order_id')::uuid) into v_orders from jsonb_array_elements(p->'stops') s;
  perform app_private.require(cardinality(v_orders) between 1 and 40, '1..40 orders per route', '22023');
  -- validate orders & precedence (pickup strictly before drop-off for every order)
  for v_o in select * from public.delivery_orders where id = any(v_orders) order by id for update loop
    perform app_private.require(v_o.status = 'ready_for_pickup', format('order %s is %s, not ready_for_pickup', v_o.id, v_o.status), '22023');
    perform app_private.require(v_terr is null or v_terr = v_o.territory_id, 'all orders must share a territory', '22023');
    v_terr := v_o.territory_id; v_revenue := v_revenue + coalesce(v_o.quoted_price_cents, 0);
    perform app_private.require(
      (select min(ord) from jsonb_array_elements(p->'stops') with ordinality e(s, ord) where (s->>'order_id')::uuid = v_o.id and s->>'kind' = 'pickup')
      < (select min(ord) from jsonb_array_elements(p->'stops') with ordinality e(s, ord) where (s->>'order_id')::uuid = v_o.id and s->>'kind' = 'dropoff'),
      format('precedence violated: order %s drop-off before pickup', v_o.id), '22023');
  end loop;
  perform app_private.require(cardinality(v_orders) = (select count(*) from public.delivery_orders where id = any(v_orders)), 'unknown order in plan', '22023');
  insert into public.routes (id, territory_id, planned_start, est_minutes, total_miles, declared_miles, distance_source, revenue_cents,
    variable_costs_cents, target_courier_pay_cents, plan, created_by)
  values (v_route, v_terr, (p->>'planned_start')::timestamptz, (p->>'est_minutes')::int, 0, (p->>'declared_miles')::numeric,
    coalesce(p->>'distance_source', 'approximate'), v_revenue, coalesce((p->>'variable_costs_cents')::int, 0),
    (p->>'target_courier_pay_cents')::int, coalesce(p->'plan', '{}'), app_private.actor_id());
  for v_stop in select * from jsonb_array_elements(p->'stops') loop
    v_seq := v_seq + 1;
    select * into v_o from public.delivery_orders where id = (v_stop->>'order_id')::uuid;
    insert into public.route_stops (route_id, seq, order_id, kind, address, postal_code, lat, lng, planned_eta)
    values (v_route, v_seq, v_o.id, v_stop->>'kind',
      case when v_stop->>'kind' = 'pickup' then v_o.pickup_address else v_o.dropoff_address end,
      case when v_stop->>'kind' = 'pickup' then v_o.pickup_postal_code else v_o.dropoff_postal_code end,
      case when v_stop->>'kind' = 'pickup' then v_o.pickup_lat else v_o.dropoff_lat end,
      case when v_stop->>'kind' = 'pickup' then v_o.pickup_lng else v_o.dropoff_lng end,
      (v_stop->>'planned_eta')::timestamptz);
  end loop;
  perform app_private.require(not exists (select 1 from public.route_stops where route_id = v_route and (lat is null or lng is null)),
    'all stops require coordinates', '22023');
  select coalesce(sum(app_private.road_miles(a.lat, a.lng, b.lat, b.lng)), 0) into v_miles
    from public.route_stops a join public.route_stops b on b.route_id = a.route_id and b.seq = a.seq + 1 where a.route_id = v_route;
  update public.routes set total_miles = round(v_miles, 2) where id = v_route;
  foreach v_o.id in array v_orders loop
    update public.delivery_orders set route_id = v_route where id = v_o.id;
    perform app_private.force_order_status(v_o.id, 'planned', 'system', 'route planned', jsonb_build_object('route_id', v_route));
  end loop;
  perform app_private.emit('route.planned', null, v_route::text, jsonb_build_object('orders', cardinality(v_orders), 'miles', v_miles));
  return v_route;
end; $$;
revoke all on function public.create_route_plan(jsonb) from public, anon, authenticated;
grant execute on function public.create_route_plan(jsonb) to service_role;

create or replace function public.cancel_route_plan(p_route uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes; v_order uuid;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found and v_r.status in ('planned','offered'), 'only unassigned routes can be cancelled', '22023');
  update public.route_offers set status = 'withdrawn', responded_at = now() where route_id = p_route and status = 'open';
  update public.routes set status = 'cancelled' where id = p_route;
  for v_order in select distinct order_id from public.route_stops where route_id = p_route loop
    if (select status from public.delivery_orders where id = v_order) = 'offered' then
      perform app_private.force_order_status(v_order, 'planned', 'ops', p_reason);
    end if;
    perform app_private.force_order_status(v_order, 'ready_for_pickup', 'ops', p_reason);
    update public.delivery_orders set route_id = null where id = v_order;
  end loop;
  perform app_private.audit(app_private.platform_org_id(), 'route.cancelled', 'route', p_route::text, null, jsonb_build_object('reason', p_reason));
end; $$;
revoke all on function public.cancel_route_plan(uuid, text) from public, anon;
grant execute on function public.cancel_route_plan(uuid, text) to authenticated, service_role;
