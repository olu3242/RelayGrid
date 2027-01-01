-- B127-B134: add orders to a planned route, price by time, live progress, learning from real days, pickup readiness, rescuing a
-- route, merchant sign-up and the pilot page. Everything that changes what happens today is off. Courier pay floors are untouched.

create function pg_temp.patch_b126(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

-- ---------------------------------------------------------------- new switches
select pg_temp.patch_b126('public.set_switch(text,boolean,text)', $q$'merchant_webhooks','weekly_report')$q$,
  $q$'merchant_webhooks','weekly_report','route_additions','time_pricing','live_progress','pickup_readiness','merchant_signup','intake_limits')$q$);
select pg_temp.patch_b126('public.control_status()', $q$'merchant_webhooks','weekly_report']) k),$q$,
  $q$'merchant_webhooks','weekly_report','route_additions','time_pricing','live_progress','pickup_readiness','merchant_signup','intake_limits']) k),
    'time_prices', app_private.setting('time_prices'), 'intake_limits', app_private.setting('intake_limits'),$q$);
select pg_temp.patch_b126('public.features_on()', $q$'merchant_api','merchant_webhooks']$q$, $q$'merchant_api','merchant_webhooks','time_pricing','live_progress','pickup_readiness']$q$);
insert into app_private.settings (key, value) values
  ('time_prices', '{"wide_minutes": 240, "wide_off_bps": 1000, "tight_minutes": 90, "tight_add_bps": 1000, "busy_from_pct": 70, "busy_add_bps": 1000}'),
  ('intake_limits', '{"max_orders_per_day": 60, "max_waiting": 10, "max_late": 5}') on conflict (key) do nothing;

-- ---------------------------------------------------------------- B127: a new order joins a route that has not started
create table public.route_additions (
  id uuid primary key default gen_random_uuid(),
  route_id uuid not null references public.routes(id) on delete cascade,
  order_id uuid not null references public.delivery_orders(id),
  courier_user_id uuid not null references auth.users(id),
  route_version int not null,
  old_pay_cents int not null, new_pay_cents int not null check (new_pay_cents >= old_pay_cents),
  added_minutes int not null, added_miles numeric(8,2) not null,
  plan jsonb not null, economics jsonb not null, before jsonb,
  status text not null default 'open' check (status in ('open','accepted','declined','expired','withdrawn')),
  expires_at timestamptz not null, created_by uuid, created_at timestamptz not null default now(), responded_at timestamptz);
create unique index route_additions_one_per_route on public.route_additions (route_id) where status = 'open';
create unique index route_additions_one_per_order on public.route_additions (order_id) where status = 'open';
create index route_additions_order_idx on public.route_additions (order_id);
create index route_additions_route_idx on public.route_additions (route_id);
create index route_additions_courier_idx on public.route_additions (courier_user_id, status);
alter table public.route_additions enable row level security;
revoke all on public.route_additions from anon, authenticated;
grant select on public.route_additions to authenticated, service_role;
create policy route_additions_read on public.route_additions for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

create function app_private.stop_miles(p_route uuid) returns numeric language sql stable security definer set search_path = '' as $$
  select round(coalesce(sum(app_private.road_miles(a.lat, a.lng, b.lat, b.lng)), 0), 2) from public.route_stops a join public.route_stops b on b.route_id = a.route_id and b.seq = a.seq + 1 where a.route_id = p_route $$;
-- Puts the order into the route. Used to try an addition out (then undone) and to carry it out, so both can never differ.
create function app_private.apply_route_addition(p_route uuid, p_order uuid, p_plan jsonb, p_pay int) returns void
language plpgsql security definer set search_path = '' as $$
declare o public.delivery_orders; s jsonb; n int := 0; v_extra numeric;
begin
  -- miles measured on the real road above our estimate are kept: an addition never lowers what the pay is based on
  select greatest(0, r.total_miles - app_private.stop_miles(p_route)) into v_extra from public.routes r where r.id = p_route;
  select * into o from public.delivery_orders where id = p_order;
  update public.route_stops set seq = seq + 1000 where route_id = p_route;
  for s in select * from jsonb_array_elements(p_plan->'stops') loop
    n := n + 1;
    if (s->>'order_id')::uuid = p_order then
      insert into public.route_stops (route_id, seq, order_id, kind, address, postal_code, lat, lng, planned_eta) values (p_route, n, p_order, s->>'kind',
        case s->>'kind' when 'pickup' then o.pickup_address else o.dropoff_address end, case s->>'kind' when 'pickup' then o.pickup_postal_code else o.dropoff_postal_code end,
        case s->>'kind' when 'pickup' then o.pickup_lat else o.dropoff_lat end, case s->>'kind' when 'pickup' then o.pickup_lng else o.dropoff_lng end, (s->>'planned_eta')::timestamptz);
    else
      update public.route_stops set seq = n, planned_eta = (s->>'planned_eta')::timestamptz where route_id = p_route and order_id = (s->>'order_id')::uuid and kind = s->>'kind' and seq > 1000;
      perform app_private.require(found, 'the plan does not match the route', '22023');
    end if;
  end loop;
  perform app_private.require(not exists (select 1 from public.route_stops where route_id = p_route and seq > 1000), 'the plan leaves out a stop', '22023');
  perform app_private.require(not exists (select 1 from public.route_stops a join public.route_stops b on b.route_id = a.route_id and b.order_id = a.order_id and b.kind = 'dropoff'
    where a.route_id = p_route and a.kind = 'pickup' and a.seq > b.seq), 'a drop-off comes before its pickup', '22023');
  perform app_private.require(not exists (select 1 from public.route_stops x join public.delivery_orders d on d.id = x.order_id
    where x.route_id = p_route and x.kind = 'dropoff' and d.window_end is not null and x.planned_eta > d.window_end), 'an order on the route would be late', '22023');
  update public.delivery_orders set route_id = p_route where id = p_order;
  update public.routes r set planned_start = greatest(r.planned_start, (p_plan->>'planned_start')::timestamptz), est_minutes = greatest((p_plan->>'est_minutes')::int, 1), courier_pay_cents = p_pay,
      variable_costs_cents = r.variable_costs_cents + coalesce((p_plan->>'added_variable_cents')::int, 0), version = r.version + 1,
      revenue_cents = (select coalesce(sum(d.quoted_price_cents), 0) from public.delivery_orders d where d.route_id = p_route and d.status <> 'cancelled'),
      total_miles = app_private.stop_miles(p_route) + coalesce(v_extra, 0)
   where r.id = p_route;
  update public.capacity_reservations c set during = tstzrange(r.planned_start, r.planned_start + make_interval(mins => r.est_minutes)) from public.routes r where r.id = p_route and c.route_id = p_route;
end; $$;

/* Asks the courier. The pay never goes down, covers the extra work and clears every floor for the whole new route; the route must
   still earn the usual minimum. Answers {"ok": false, "reason": …} when it does not fit: the order then simply stays in the pool. */
create function public.propose_route_addition(p_route uuid, p_order uuid, p_plan jsonb, p_added_pay int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.routes; o public.delivery_orders; e0 jsonb; e jsonb; v_pay int; v_id uuid; v_why text; v_before jsonb;
begin
  perform app_private.require((select auth.uid()) is null, 'additions are proposed by the planning service only');
  perform app_private.require(app_private.switch_on('route_additions'), 'adding orders to a route is switched off', '55000');
  select * into r from public.routes where id = p_route for update;
  select * into o from public.delivery_orders where id = p_order for update;
  if r.status is distinct from 'assigned' or r.planned_start < now() - interval '30 minutes' then return '{"ok": false, "reason": "the route has started or is not taken"}'; end if;
  if o.status is distinct from 'ready_for_pickup' or o.route_id is not null or o.territory_id is distinct from r.territory_id then return '{"ok": false, "reason": "the order is not waiting in this area"}'; end if;
  if exists (select 1 from public.route_additions a where (a.route_id = p_route or a.order_id = p_order) and a.status = 'open') then return '{"ok": false, "reason": "the courier is already being asked"}'; end if;
  if exists (select 1 from public.route_additions a where a.route_id = p_route and a.order_id = p_order and a.status = 'declined') then return '{"ok": false, "reason": "the courier declined this order"}'; end if;
  if cardinality(app_private.courier_ineligibility(r.courier_user_id)) > 0 then return '{"ok": false, "reason": "the courier is not eligible"}'; end if;
  v_pay := r.courier_pay_cents + greatest(coalesce(p_added_pay, 0), 0);
  e0 := app_private.offer_economics(p_route, r.courier_user_id, r.courier_pay_cents);
  begin                                                                            -- tried out on the real tables, then undone
    perform app_private.apply_route_addition(p_route, p_order, p_plan, v_pay);
    v_pay := greatest(v_pay, (app_private.offer_economics(p_route, r.courier_user_id, v_pay)->'metrics'->>'min_floor_pay_cents')::int);
    e := app_private.offer_economics(p_route, r.courier_user_id, v_pay);
    raise exception 'undo' using errcode = 'RG000';
  exception when sqlstate 'RG000' then null;
    when exclusion_violation then v_why := 'the courier has another route right after this one';
    when sqlstate '22023' then v_why := sqlerrm;
  end;
  if v_why is null and not (e->>'ok')::boolean then v_why := (select string_agg(x, '; ') from jsonb_array_elements_text(e->'reasons') x); end if;
  if v_why is null and (e->'metrics'->>'route_contribution_cents')::int < (e0->'metrics'->>'route_contribution_cents')::int then v_why := 'the route would earn less than without it'; end if;
  if v_why is not null then return jsonb_build_object('ok', false, 'reason', v_why); end if;
  insert into public.route_additions (route_id, order_id, courier_user_id, route_version, old_pay_cents, new_pay_cents, added_minutes, added_miles, plan, economics, expires_at, created_by)
  values (p_route, p_order, r.courier_user_id, r.version, r.courier_pay_cents, v_pay, (e->'metrics'->>'est_minutes')::int - (e0->'metrics'->>'est_minutes')::int,
    (e->'metrics'->>'total_miles')::numeric - (e0->'metrics'->>'total_miles')::numeric, p_plan, e, now() + interval '5 minutes', app_private.actor_id()) returning id into v_id;
  perform app_private.emit('route.addition_proposed', null, p_route::text, jsonb_build_object('addition', v_id, 'order', p_order, 'courier', r.courier_user_id, 'pay_cents', v_pay));
  return jsonb_build_object('ok', true, 'id', v_id, 'pay_cents', v_pay);
end; $$;

-- The courier's answer. Saying no costs nothing: the route and its pay stay as they were.
create function public.answer_route_addition(p_id uuid, p_accept boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare a public.route_additions; r public.routes; o public.delivery_orders; e jsonb; v_uid uuid := (select auth.uid()); v_status text;
begin
  select * into a from public.route_additions where id = p_id;
  perform app_private.require(found and a.courier_user_id = v_uid, 'request not found', 'P0002');
  select * into r from public.routes where id = a.route_id for update;
  select * into o from public.delivery_orders where id = a.order_id for update;
  select * into a from public.route_additions where id = p_id for update;
  perform app_private.require(a.status = 'open', 'this request is ' || a.status, '22023');
  v_status := case when not p_accept then 'declined' when a.expires_at <= now() then 'expired'
    when r.status <> 'assigned' or r.courier_user_id is distinct from v_uid or r.version <> a.route_version or o.status <> 'ready_for_pickup' or o.route_id is not null
      or cardinality(app_private.courier_ineligibility(v_uid)) > 0 then 'withdrawn' else 'accepted' end;
  if v_status = 'accepted' then
    begin
      perform app_private.apply_route_addition(a.route_id, a.order_id, a.plan, a.new_pay_cents);
      e := app_private.offer_economics(a.route_id, v_uid, a.new_pay_cents);
      if not (e->>'ok')::boolean then raise exception 'undo' using errcode = 'RG000'; end if;
      update public.route_additions set before = (select jsonb_build_object('offer', f.id, 'economics', f.economics, 'acceptance_economics', f.acceptance_economics) from public.route_offers f where f.route_id = a.route_id and f.status = 'accepted') where id = p_id;
      -- the accepted offer is the agreement the courier's earnings are counted from; what it said before is kept in `before`
      update public.route_offers set guaranteed_pay_cents = a.new_pay_cents, economics = e, acceptance_economics = e where route_id = a.route_id and status = 'accepted';
      perform app_private.force_order_status(a.order_id, x, 'system', 'joined a planned route', jsonb_build_object('route_id', a.route_id, 'addition', p_id)) from unnest(array['planned','offered']) x;
      perform app_private.force_order_status(a.order_id, 'assigned', 'courier', 'courier agreed to the new pay', jsonb_build_object('addition', p_id));
      perform app_private.emit('route.addition_accepted', null, a.route_id::text, jsonb_build_object('order', a.order_id, 'courier', v_uid, 'pay_cents', a.new_pay_cents));
    exception when sqlstate 'RG000' or exclusion_violation or sqlstate '22023' then v_status := 'withdrawn';
    end;
  end if;
  update public.route_additions set status = v_status, responded_at = now() where id = p_id;
  if v_status <> 'accepted' then perform app_private.request_replan(o.territory_id, 'addition_' || v_status); end if;
  perform app_private.audit(app_private.platform_org_id(), 'route_addition.' || v_status, 'route', a.route_id::text, jsonb_build_object('pay_cents', a.old_pay_cents), jsonb_build_object('order', a.order_id, 'pay_cents', a.new_pay_cents));
  return v_status;
end; $$;

-- The two ZIP codes of a request (as in an offer), for the courier who is asked: the order is not theirs to read yet.
create function public.addition_stops(p_id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('pickup', jsonb_build_object('address', o.pickup_postal_code), 'dropoff', jsonb_build_object('address', o.dropoff_postal_code))
    from public.route_additions a join public.delivery_orders o on o.id = a.order_id where a.id = p_id and a.status = 'open' and a.courier_user_id = (select auth.uid()) $$;

-- Operations see who it was; profiles stay readable only by their owner.
create function public.person_name(p_id uuid) returns text language sql stable security definer set search_path = '' as $$
  select nullif(p.display_name, '') from public.profiles p where p.id = p_id and app_private.is_platform_role(array['owner','admin','dispatcher']) $$;

-- ---------------------------------------------------------------- B128: the price depends on the time
/* How full a time is, in percent of what the couriers on shift can do in it; null while nobody published hours for it. */
create function app_private.time_fill(p_start timestamptz, p_end timestamptz, p_except uuid default null) returns numeric
language sql stable security definer set search_path = '' as $$
  select 100.0 * (select count(*) from app_private.booked_windows(p_except) b where b.s >= p_start and b.e <= p_end)
    / nullif((app_private.setting('promise')->>'per_hour')::numeric * app_private.courier_hours(p_start, p_end), 0) $$;
-- A wide time costs less, because it can share a trip; a tight or nearly full one costs more. Null: no change to the price.
create function public.time_price(p_start timestamptz, p_end timestamptz, p_except uuid default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t jsonb := app_private.setting('time_prices'); v_min numeric; v_bps int := 0; v_why text[] := '{}';
begin
  if p_end is null or not app_private.switch_on('time_pricing') or not ((select auth.uid()) is null or app_private.current_user_active()) then return null; end if;
  v_min := extract(epoch from p_end - coalesce(p_start, p_end - interval '2 hours')) / 60;
  if v_min >= (t->>'wide_minutes')::int then return jsonb_build_object('kind', 'wide', 'bps', -(t->>'wide_off_bps')::int, 'label', 'Wide delivery time'); end if;
  if v_min <= (t->>'tight_minutes')::int then v_bps := v_bps + (t->>'tight_add_bps')::int; v_why := v_why || 'tight'::text; end if;
  if app_private.time_fill(coalesce(p_start, p_end - interval '2 hours'), p_end, p_except) >= (t->>'busy_from_pct')::int then v_bps := v_bps + (t->>'busy_add_bps')::int; v_why := v_why || 'busy'::text; end if;
  return case when v_bps = 0 then null else jsonb_build_object('kind', array_to_string(v_why, '_'), 'bps', v_bps, 'label', initcap(v_why[1]) || case when cardinality(v_why) > 1 then ' and busy' else '' end || ' delivery time') end;
end; $$;
-- The times a merchant can choose from, with what each does to the price: wide ones first, then the two-hour ones.
create function public.delivery_time_options(p_limit int default 12) returns table (starts_at timestamptz, ends_at timestamptz, kind text, bps int)
language plpgsql stable security definer set search_path = '' as $$
declare f record; v jsonb; w interval := make_interval(mins => (app_private.setting('time_prices')->>'wide_minutes')::int);
begin
  if not app_private.switch_on('delivery_promise') or not ((select auth.uid()) is null or app_private.current_user_active()) then return; end if;
  if app_private.switch_on('time_pricing') then
    for f in select x s, x + w e from (select ((now() at time zone 'America/Chicago')::date + d + make_interval(hours => h)) at time zone 'America/Chicago' x from generate_series(0, 3) d, unnest(array[8, 12, 16]) h) y
              where x > now() and x < now() + interval '3 days' order by x loop
      if app_private.courier_hours(f.s, f.e) >= 1 and app_private.promise_fits(f.s, f.e) then
        v := public.time_price(f.s, f.e); starts_at := f.s; ends_at := f.e; kind := v->>'kind'; bps := coalesce((v->>'bps')::int, 0); return next;
      end if;
    end loop;
  end if;
  for f in select * from app_private.free_times(least(greatest(p_limit, 1), 24)) loop
    v := public.time_price(f.starts_at, f.ends_at); starts_at := f.starts_at; ends_at := f.ends_at; kind := v->>'kind'; bps := coalesce((v->>'bps')::int, 0); return next;
  end loop;
end; $$;
-- While prices depend on the time, another time needs another quote. Otherwise the quote is kept, as before.
create or replace function public.move_order_time(p_order uuid, p_start timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
declare d public.delivery_orders; v_again boolean := app_private.switch_on('time_pricing');
begin
  select * into d from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and app_private.can_manage_order(p_order), 'order not found', 'P0002');
  perform app_private.require(d.status = 'quoted', 'only an order that is priced and not booked can be moved this way', '22023');
  perform app_private.require(p_end > now() and p_end - p_start between interval '30 minutes' and interval '12 hours', 'choose a time of 30 minutes to 12 hours that is not over', '22023');
  update public.delivery_orders set window_start = p_start, window_end = p_end, version = version + 1, status = case when v_again then 'draft' else status end,
    quoted_price_cents = case when v_again then null else quoted_price_cents end, current_quote_id = case when v_again then null else current_quote_id end where id = p_order;
  perform app_private.record_order_event(d, d.status, case when v_again then 'draft' else d.status end, 'amended', 'user', 'moved to another delivery time', null,
    jsonb_build_object('fields', '["window_start","window_end"]'::jsonb, 'from', d.window_end, 'to', p_end, 'requote_required', v_again));
end; $$;
create function public.set_time_prices(p jsonb, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb := app_private.setting('time_prices'); v jsonb; k text;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  foreach k in array array['wide_off_bps','tight_add_bps','busy_add_bps'] loop perform app_private.require((p->>k)::int between 0 and 3000, 'a price change is 0 to 30 percent', '22023'); end loop;
  perform app_private.require((p->>'busy_from_pct')::int between 30 and 100, 'choose 30 to 100 percent for a busy time', '22023');
  v := v_before || jsonb_build_object('wide_off_bps', (p->>'wide_off_bps')::int, 'tight_add_bps', (p->>'tight_add_bps')::int, 'busy_add_bps', (p->>'busy_add_bps')::int, 'busy_from_pct', (p->>'busy_from_pct')::int);
  update app_private.settings set value = v, updated_at = now() where key = 'time_prices';
  perform app_private.audit(app_private.platform_org_id(), 'time_prices.changed', 'setting', 'time_prices', v_before, v || jsonb_build_object('reason', trim(p_reason)));
end; $$;

-- ---------------------------------------------------------------- B131: is the parcel ready?
create table public.pickup_readiness (
  order_id uuid primary key references public.delivery_orders(id) on delete cascade,
  ready_at timestamptz not null, note text check (length(note) <= 200),
  set_by uuid references auth.users(id), created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index pickup_readiness_set_by_fk_idx on public.pickup_readiness (set_by);
alter table public.pickup_readiness enable row level security;
revoke all on public.pickup_readiness from anon, authenticated;
grant select on public.pickup_readiness to authenticated, service_role;
create policy pickup_readiness_read on public.pickup_readiness for select to authenticated using (exists (select 1 from public.delivery_orders o where o.id = order_id));

-- ---------------------------------------------------------------- B129: arrival times that follow the courier's scans
alter table public.route_stops add column expected_at timestamptz;
create table public.courier_positions (
  courier_user_id uuid primary key references public.courier_profiles(user_id) on delete cascade,
  route_id uuid not null references public.routes(id) on delete cascade,
  lat numeric(7,3) not null check (lat between -90 and 90), lng numeric(7,3) not null check (lng between -180 and 180),   -- about 100 metres
  at timestamptz not null default now(), shared_since timestamptz not null default now());
create index courier_positions_route_fk_idx on public.courier_positions (route_id);
alter table public.courier_positions enable row level security;
revoke all on public.courier_positions from anon, authenticated;
grant select on public.courier_positions to authenticated, service_role;
create policy courier_positions_read on public.courier_positions for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

-- From the last scan (or a newer shared position) the rest of the route is timed again: drive, wait for a parcel or a time that has not begun, hand over.
create function app_private.retime_route(p_route uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare pr jsonb := (public.active_policy('merchant_pricing')).params; v_service interval; v_speed numeric; l public.route_stops; c public.courier_positions; s record; t timestamptz; v_lat numeric; v_lng numeric;
begin
  v_service := make_interval(mins => coalesce((pr->>'service_minutes_per_stop')::int, 0)); v_speed := (pr->>'avg_speed_mph')::numeric;
  select * into l from public.route_stops where route_id = p_route and coalesce(completed_at, arrived_at) is not null order by coalesce(completed_at, arrived_at) desc, seq desc limit 1;
  if not found then return; end if;
  -- still at the door of a pickup: the parcel leaves when the shop says it is ready
  t := coalesce(l.completed_at, greatest(now(), l.arrived_at + v_service, case when l.kind = 'pickup' then (select p.ready_at from public.pickup_readiness p where p.order_id = l.order_id) end)); v_lat := l.lat; v_lng := l.lng;
  select * into c from public.courier_positions where route_id = p_route;
  if found and l.completed_at is not null and c.at > t then t := c.at; v_lat := c.lat; v_lng := c.lng; end if;
  for s in select x.seq, x.lat, x.lng, x.kind, d.window_start, p.ready_at from public.route_stops x join public.delivery_orders d on d.id = x.order_id left join public.pickup_readiness p on p.order_id = d.id
            where x.route_id = p_route and x.arrived_at is null and x.completed_at is null and d.route_id = p_route and d.status in ('assigned','arrived_pickup','picked_up','in_transit') order by x.seq loop
    t := t + make_interval(secs => (app_private.road_miles(v_lat, v_lng, s.lat, s.lng) / v_speed * 3600)::int);
    t := greatest(t, now(), case when s.kind = 'pickup' then s.ready_at else s.window_start end);
    update public.route_stops set expected_at = t where route_id = p_route and seq = s.seq;
    t := t + v_service; v_lat := s.lat; v_lng := s.lng;
  end loop;
end; $$;

-- Every scan also leaves its time on the stop: what B130 learns from, and what waiting pay is counted from.
create function app_private.stamp_stop() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_route uuid; v_kind text := case when new.to_status in ('arrived_pickup','picked_up') then 'pickup' else 'dropoff' end;
begin
  select route_id into v_route from public.delivery_orders where id = new.order_id;
  if v_route is null then return null; end if;
  update public.route_stops set arrived_at = case when new.to_status in ('arrived_pickup','arrived_dropoff') then new.created_at else coalesce(arrived_at, new.created_at) end,
         completed_at = case when new.to_status in ('picked_up','delivered','failed') then new.created_at else completed_at end
   where route_id = v_route and order_id = new.order_id and kind = v_kind and (new.to_status <> 'failed' or arrived_at is not null);
  if new.to_status = 'picked_up' then
    update public.route_rescues x set status = 'handed_over', handed_over_at = now() where x.new_route_id = v_route and x.status = 'waiting'
       and not exists (select 1 from public.delivery_orders d where d.route_id = v_route and d.status in ('planned','offered','assigned','arrived_pickup'));
  end if;
  if app_private.switch_on('live_progress') then perform app_private.retime_route(v_route); end if;
  return null;
end; $$;
create trigger order_events_stamp_stop after insert on public.order_events for each row
  when (new.event = 'status_changed' and new.to_status in ('arrived_pickup','picked_up','arrived_dropoff','delivered','failed')) execute function app_private.stamp_stop();

-- Sharing is the courier's choice, for this route only. One position is kept, the newest, and it goes when the route ends.
create function public.share_position(p_route uuid, p_lat numeric, p_lng numeric) returns timestamptz
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.switch_on('live_progress'), 'sharing a location is switched off', '55000');
  perform app_private.require(exists (select 1 from public.routes where id = p_route and courier_user_id = (select auth.uid()) and status = 'in_progress'), 'route not found or not under way', 'P0002');
  insert into public.courier_positions (courier_user_id, route_id, lat, lng) values ((select auth.uid()), p_route, round(p_lat, 3), round(p_lng, 3))
  on conflict (courier_user_id) do update set lat = excluded.lat, lng = excluded.lng, at = now(), route_id = excluded.route_id,
    shared_since = case when public.courier_positions.route_id = excluded.route_id then public.courier_positions.shared_since else now() end;
  perform app_private.retime_route(p_route);
  return (select min(coalesce(s.expected_at, s.planned_eta)) from public.route_stops s where s.route_id = p_route and s.arrived_at is null);
end; $$;
create function public.stop_sharing() returns void language sql security definer set search_path = '' as $$ delete from public.courier_positions where courier_user_id = (select auth.uid()) $$;
create function app_private.forget_position() returns trigger language plpgsql security definer set search_path = '' as $$
begin delete from public.courier_positions where route_id = new.id; return null; end; $$;
create trigger routes_forget_position after update of status on public.routes for each row when (old.status = 'in_progress' and new.status <> 'in_progress') execute function app_private.forget_position();

-- As before, now from the newest arrival time of each stop, and with pickups that are not ready yet.
create or replace function app_private.expected_arrivals() returns table (order_id uuid, expected_at timestamptz, promised_at timestamptz, reason text)
language sql stable security definer set search_path = '' as $$
  with slip as (
    select r.id, r.status, greatest(interval '0', now() - min(coalesce(s.expected_at, s.planned_eta)), max(case when s.kind = 'pickup' then p.ready_at - coalesce(s.expected_at, s.planned_eta) end)) behind
      from public.routes r join public.route_stops s on s.route_id = r.id join public.delivery_orders d on d.id = s.order_id and d.route_id = r.id left join public.pickup_readiness p on p.order_id = d.id
     where r.status in ('planned','offered','assigned','in_progress')
       and case s.kind when 'pickup' then d.status in ('ready_for_pickup','planned','offered','assigned','arrived_pickup') else d.status in ('planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff') end
     group by r.id)
  select d.id, case when x.id is null then greatest(greatest(now(), y.ready_at) + make_interval(mins => p.risk + 20 + p.drive), d.window_start)   -- no courier: what is left of the safety time, 20 minutes to reach and load, the drive
            else greatest(coalesce(s.expected_at, s.planned_eta) + x.behind, now()) end, d.window_end,
         case when x.id is null or x.status in ('planned','offered') then 'no_courier' when x.status = 'assigned' then 'not_started' else 'running_behind' end
    from public.delivery_orders d cross join lateral (select (app_private.setting('promise')->>'risk_minutes')::int risk,
           ceil(coalesce(app_private.road_miles(d.pickup_lat, d.pickup_lng, d.dropoff_lat, d.dropoff_lng), 8) / ((public.active_policy('merchant_pricing')).params->>'avg_speed_mph')::numeric * 60)::int drive) p
         left join public.pickup_readiness y on y.order_id = d.id
         left join slip x on x.id = d.route_id left join public.route_stops s on s.route_id = d.route_id and s.order_id = d.id and s.kind = 'dropoff'
   where d.window_end is not null and d.status in ('ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff') $$;
-- The recipient sees when, and how many stops come first. Never where the courier is.
select pg_temp.patch_b126('public.get_tracking(text)', $q$'note_open', app_private.recipient_note_open(d.status)$q$, $q$'arrival', (select jsonb_build_object('at', greatest(s.expected_at, now()), 'stops_before', (select count(distinct (b.lat, b.lng)) from public.route_stops b where b.route_id = s.route_id and b.seq < s.seq and b.arrived_at is null and (b.lat, b.lng) is distinct from (s.lat, s.lng)))
        from public.route_stops s where s.route_id = d.route_id and s.order_id = d.id and s.kind = 'dropoff' and s.expected_at is not null and s.arrived_at is null and d.status in ('picked_up','in_transit') and app_private.switch_on('live_progress')),
    'changed', exists (select 1 from public.route_rescues x where x.new_route_id = d.route_id and x.status = 'waiting'),
    'note_open', app_private.recipient_note_open(d.status)$q$);
select pg_temp.patch_b126('public.my_data_export()', $q$'privacy_requests', coalesce($q$, $q$'shared_location', (select jsonb_build_object('lat', c.lat, 'lng', c.lng, 'at', c.at, 'note', 'kept only while a route is under way') from public.courier_positions c where c.courier_user_id = v_uid),
    'privacy_requests', coalesce($q$);

-- The merchant says it is ready, or will be in so many minutes. The plan, the courier and the recipient's time follow.
create function public.set_pickup_ready(p_order uuid, p_in_minutes int default 0, p_note text default null) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare d public.delivery_orders; v_at timestamptz := now() + make_interval(mins => p_in_minutes);
begin
  perform app_private.require(app_private.switch_on('pickup_readiness'), 'pickup times are switched off', '55000');
  select * into d from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and app_private.can_manage_order(p_order), 'order not found', 'P0002');
  perform app_private.require(d.status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup'), 'the parcel was already collected or the order is not booked', '22023');
  perform app_private.require(p_in_minutes between 0 and 240, 'choose 0 to 240 minutes', '22023');
  insert into public.pickup_readiness (order_id, ready_at, note, set_by) values (p_order, v_at, nullif(trim(p_note), ''), (select auth.uid()))
  on conflict (order_id) do update set ready_at = excluded.ready_at, note = excluded.note, set_by = excluded.set_by, updated_at = now();
  if d.route_id is not null and app_private.switch_on('live_progress') then perform app_private.retime_route(d.route_id); end if;
  perform app_private.emit(case when p_in_minutes = 0 then 'pickup.ready' else 'pickup.delayed' end, d.organization_id, p_order::text, jsonb_build_object('ready_at', v_at, 'route', d.route_id));
  return v_at;
end; $$;
-- ---------------------------------------------------------------- B132: the courier cannot go on
create table public.route_rescues (
  id uuid primary key default gen_random_uuid(),
  route_id uuid not null references public.routes(id), new_route_id uuid references public.routes(id),
  from_courier uuid not null references auth.users(id), reason text not null check (length(reason) between 3 and 500),
  place_address text, place_postal_code text, held int not null, sent_back int not null,
  paid_cents int not null, pay_detail jsonb not null,
  status text not null check (status in ('waiting','handed_over','nothing_held')),
  created_by uuid, created_at timestamptz not null default now(), handed_over_at timestamptz);
create unique index route_rescues_new_route_idx on public.route_rescues (new_route_id) where new_route_id is not null;
create unique index route_rescues_route_idx on public.route_rescues (route_id);
create index route_rescues_courier_idx on public.route_rescues (from_courier, status);
alter table public.route_rescues enable row level security;
revoke all on public.route_rescues from anon, authenticated;
grant select on public.route_rescues to authenticated, service_role;
create policy route_rescues_read on public.route_rescues for select to authenticated using (from_courier = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher'])
  or exists (select 1 from public.routes r where r.id = new_route_id and r.courier_user_id = (select auth.uid())));
-- (B131) How long couriers stood at each merchant. Three waits over the limit in the period are a pattern, not an accident.
create function public.pickup_waits(p_days int default 30) returns table (organization_id uuid, merchant text, pickups int, typical_minutes int, long_waits int, repeated boolean)
language sql stable security definer set search_path = '' as $$
  select x.org, x.name, count(*)::int, round(percentile_cont(0.5) within group (order by x.w))::int, count(*) filter (where x.w > x.lim)::int, count(*) filter (where x.w > x.lim) >= 3
    from (select o.id org, o.name, extract(epoch from s.completed_at - s.arrived_at) / 60 w, ((public.active_policy('courier_compensation')).params->>'max_expected_wait_minutes')::int lim
            from public.route_stops s join public.delivery_orders d on d.id = s.order_id join public.organizations o on o.id = d.organization_id
           where s.kind = 'pickup' and s.completed_at > now() - make_interval(days => least(greatest(p_days, 1), 90)) and s.completed_at >= s.arrived_at
             and not exists (select 1 from public.route_rescues r where r.new_route_id = s.route_id)
             and (app_private.is_platform_role(array['owner','admin','dispatcher']) or app_private.has_org_role(o.id, array['owner','admin','dispatcher']))) x
   group by x.org, x.name order by 5 desc, 2 $$;

insert into app_private.order_transitions values ('picked_up','planned','{system}',true), ('in_transit','planned','{system}',true), ('arrived_dropoff','planned','{system}',true);

-- The receiving courier scans every parcel; the first courier's scan at the shop does not count for them.
select pg_temp.patch_b126('app_private.evidence_gaps(public.delivery_orders,text)', $q$e.kind in ('pickup_scan','pickup_photo'))$q$,
  $q$e.kind in ('pickup_scan','pickup_photo')
              and (e.route_id = p_order.route_id or not exists (select 1 from public.route_rescues x where x.new_route_id = p_order.route_id)))$q$);
-- A parcel that must be handed over goes out even if the trip earns nothing. Courier pay is the same as for any route.
select pg_temp.patch_b126('app_private.min_margin(uuid,int)', $q$select case when app_private.switch_on('late_control')$q$,
  $q$select case when exists (select 1 from public.route_rescues x where x.new_route_id = p_route) then -1000000 when app_private.switch_on('late_control')$q$);
-- A breakdown can be far from everybody: for a rescue the drive to the first stop may be twice as long. Those miles are in the pay, and saying no costs nothing.
select pg_temp.patch_b126('app_private.offer_economics(uuid,uuid,int)', $q$if v_pickup > (comp->>'max_unpaid_repositioning_miles')::numeric and v_pickup_known then$q$,
  $q$if v_pickup > (comp->>'max_unpaid_repositioning_miles')::numeric * (case when exists (select 1 from public.route_rescues x where x.new_route_id = p_route) then 2 else 1 end) and v_pickup_known then$q$);
create function app_private.keep_rescued_parcels() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(not exists (select 1 from public.route_rescues x where x.new_route_id = old.route_id and x.status = 'waiting'),
    'a courier is holding this parcel: offer the rescue route again until somebody collects it', '22023');
  return new;
end; $$;
create trigger delivery_orders_keep_rescued before update of status on public.delivery_orders for each row
  when (old.route_id is not null and old.status in ('planned','offered','assigned','arrived_pickup') and new.status in ('ready_for_pickup','cancelled','on_hold')) execute function app_private.keep_rescued_parcels();

/* Parcels on board go to a new route that starts where the courier is; orders not collected yet go back to the pool. The first courier
   is paid the full share of every parcel delivered or carried, and never less than the hourly floor for the work done so far. */
create function public.rescue_route(p_route uuid, p_reason text, p_place jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.routes; l public.route_stops; o public.delivery_orders; s record; comp jsonb := (public.active_policy('courier_compensation')).params; pr jsonb := (public.active_policy('merchant_pricing')).params;
  v_uid uuid := (select auth.uid()); v_reason text := trim(coalesce(p_reason, '')); v_held uuid[]; v_open uuid[]; v_lat numeric; v_lng numeric; v_addr text; v_zip text; b jsonb; v_new uuid; v_n int := 0; v_t timestamptz;
  v_miles numeric; v_min int; v_fair int; v_shares int := 0; v_top int; v_share int; v_speed numeric := (pr->>'avg_speed_mph')::numeric; v_service int := coalesce((pr->>'service_minutes_per_stop')::int, 0); v_plat numeric; v_plng numeric; v_rmiles numeric := 0; v_rmin int; v_id uuid;
begin
  select * into r from public.routes where id = p_route for update;
  perform app_private.require(found and (r.courier_user_id = v_uid or v_uid is null or app_private.is_platform_role(array['owner','admin','dispatcher'])), 'route not found', 'P0002');
  perform app_private.require(r.status = 'in_progress', 'only a route under way can be rescued; before that, release or reassign it', '22023');
  perform app_private.require(length(v_reason) between 3 and 500, 'say what happened', '22023');
  select array_agg(d.id order by d.id) filter (where d.status in ('picked_up','in_transit','arrived_dropoff')), array_agg(d.id order by d.id) filter (where d.status in ('assigned','arrived_pickup','on_hold'))
    into v_held, v_open from (select * from public.delivery_orders where route_id = p_route order by id for update) d;
  v_held := coalesce(v_held, '{}'); v_open := coalesce(v_open, '{}');
  perform app_private.require(cardinality(v_held) + cardinality(v_open) > 0, 'nothing on this route is waiting for another courier', '22023');
  select * into l from public.route_stops where route_id = p_route and arrived_at is not null order by arrived_at desc, seq desc limit 1;
  v_addr := coalesce(nullif(trim(p_place->>'address'), ''), case when p_place->>'lat' is not null then round((p_place->>'lat')::numeric, 5) || ', ' || round((p_place->>'lng')::numeric, 5) end, l.address);
  v_zip := case when v_addr = l.address then l.postal_code else nullif(p_place->>'postal_code', '') end;
  v_lat := coalesce((p_place->>'lat')::numeric, l.lat); v_lng := coalesce((p_place->>'lng')::numeric, l.lng);
  perform app_private.require(v_lat is not null and (p_place->>'lat' is not null or nullif(trim(p_place->>'address'), '') is null), 'the meeting place could not be found', '22023');

  -- fair pay for what was done
  select f.acceptance_economics->'breakdown' into b from public.route_offers f where f.route_id = p_route and f.status = 'accepted';
  select coalesce(sum(app_private.road_miles(x.plat, x.plng, x.lat, x.lng)), 0) into v_miles from (select lat, lng, lag(lat) over (order by arrived_at, seq) plat, lag(lng) over (order by arrived_at, seq) plng
    from public.route_stops where route_id = p_route and arrived_at is not null) x where x.plat is not null;
  v_miles := v_miles + coalesce((b->>'pickup_travel_miles')::numeric, 0) + coalesce(app_private.road_miles(l.lat, l.lng, v_lat, v_lng), 0);
  v_min := coalesce((b->>'pickup_travel_minutes')::int, 0) + ceil(coalesce(extract(epoch from now() - (select min(arrived_at) from public.route_stops where route_id = p_route)) / 60, 0))::int;
  v_fair := least(r.courier_pay_cents, greatest((comp->>'min_guaranteed_cents')::int, ceil(v_miles * (comp->>'min_cents_per_total_mile')::numeric)::int,
    ceil((comp->>'min_est_net_hourly_cents')::numeric * v_min / 60 + v_miles * coalesce((select vehicle_cost_cents_per_mile from public.courier_profiles where user_id = r.courier_user_id), (comp->>'default_vehicle_cost_cents_per_mile')::int))::int));
  for s in select distinct x.order_id from public.route_stops x join public.delivery_orders d on d.id = x.order_id and d.route_id = p_route where x.route_id = p_route and d.status <> 'cancelled' and not x.order_id = any(v_open) loop
    select p.pay_cents into v_share from app_private.route_order_pay(p_route, s.order_id) p;
    v_shares := v_shares + coalesce(v_share, 0);
    if s.order_id = any(v_held) and v_share > 0 then                               -- paid for carrying it; the next courier is paid by the new route
      perform app_private.post_entry('courier:' || s.order_id || ':' || p_route, 'courier_accrual', s.order_id, 'courier pay: carried until handed over', jsonb_build_array(
        jsonb_build_object('account', '5000', 'amount_cents', v_share, 'courier_user_id', r.courier_user_id), jsonb_build_object('account', '2000', 'amount_cents', -v_share, 'courier_user_id', r.courier_user_id)));
    end if;
  end loop;
  v_top := greatest(0, v_fair - v_shares);
  if v_top > 0 then
    perform app_private.post_entry('rescue:' || p_route, 'courier_accrual', null, 'courier pay: work done before the route stopped', jsonb_build_array(
      jsonb_build_object('account', '5000', 'amount_cents', v_top, 'courier_user_id', r.courier_user_id), jsonb_build_object('account', '2000', 'amount_cents', -v_top, 'courier_user_id', r.courier_user_id)));
  end if;

  for o in select * from public.delivery_orders where id = any(v_open) loop         -- back to the pool: the parcel is still at the shop
    if o.status in ('assigned','arrived_pickup') then perform app_private.force_order_status(o.id, case o.status when 'assigned' then 'planned' else 'on_hold' end, 'system', v_reason, null, 'rescued'); end if;
    perform app_private.force_order_status(o.id, 'ready_for_pickup', 'system', 'waits for another courier', null, 'rescued');
    update public.delivery_orders set route_id = null where id = o.id;
  end loop;
  if cardinality(v_held) > 0 then
    v_t := now() + interval '5 minutes';
    insert into public.routes (territory_id, planned_start, est_minutes, total_miles, distance_source, revenue_cents, target_courier_pay_cents, plan, created_by)
    values (r.territory_id, v_t, 1, 0, 'approximate', (select coalesce(sum(quoted_price_cents), 0) from public.delivery_orders where id = any(v_held)), (comp->>'min_guaranteed_cents')::int,
      jsonb_build_object('engine', 'rescue', 'rescued_from', p_route), app_private.actor_id()) returning id into v_new;
    for s in select 0 part, x.order_id, 'pickup' kind, v_addr address, v_zip postal_code, v_lat lat, v_lng lng, x.seq from public.route_stops x where x.route_id = p_route and x.kind = 'dropoff' and x.order_id = any(v_held)
      union all select 1, x.order_id, 'dropoff', x.address, x.postal_code, x.lat, x.lng, x.seq from public.route_stops x where x.route_id = p_route and x.kind = 'dropoff' and x.order_id = any(v_held) order by 1, 8 loop
      v_n := v_n + 1;
      if v_plat is not null then v_rmiles := v_rmiles + app_private.road_miles(v_plat, v_plng, s.lat, s.lng); v_t := v_t + make_interval(secs => (app_private.road_miles(v_plat, v_plng, s.lat, s.lng) / v_speed * 3600)::int, mins => v_service); end if;
      insert into public.route_stops (route_id, seq, order_id, kind, address, postal_code, lat, lng, planned_eta) values (v_new, v_n, s.order_id, s.kind, s.address, s.postal_code, s.lat, s.lng, v_t);
      v_plat := s.lat; v_plng := s.lng;
    end loop;
    v_rmin := greatest(ceil(v_rmiles / v_speed * 60 + v_n * v_service)::int, 1);
    update public.routes set total_miles = round(v_rmiles, 2), est_minutes = v_rmin, target_courier_pay_cents = greatest((comp->>'min_guaranteed_cents')::int,
      round((comp->>'base_cents')::numeric + (comp->>'per_total_mile_cents')::numeric * (v_rmiles + (comp->>'max_unpaid_repositioning_miles')::numeric) + (comp->>'per_minute_cents')::numeric * v_rmin + (comp->>'per_extra_stop_cents')::numeric * (v_n - 2))::int) where id = v_new;
    foreach v_id in array v_held loop
      perform app_private.force_order_status(v_id, 'planned', 'system', v_reason, jsonb_build_object('rescued_from', p_route), 'rescued');
      update public.delivery_orders set route_id = v_new where id = v_id;
    end loop;
    perform app_private.emit('route.planned', null, v_new::text, jsonb_build_object('orders', cardinality(v_held), 'miles', v_rmiles, 'rescued_from', p_route));
  end if;
  update public.routes set revenue_cents = (select coalesce(sum(quoted_price_cents), 0) from public.delivery_orders where route_id = p_route and status <> 'cancelled') where id = p_route;
  perform app_private.maybe_complete_route(p_route);
  update public.courier_availability set during = tstzrange(lower(during), now()) where courier_user_id = r.courier_user_id and during @> now() and lower(during) < now();   -- no new offers until they add hours again
  insert into public.route_rescues (route_id, new_route_id, from_courier, reason, place_address, place_postal_code, held, sent_back, paid_cents, pay_detail, status, created_by)
  values (p_route, v_new, r.courier_user_id, v_reason, case when v_new is not null then v_addr end, case when v_new is not null then v_zip end, cardinality(v_held), cardinality(v_open), v_shares + v_top,
    jsonb_build_object('agreed_cents', r.courier_pay_cents, 'parcel_shares_cents', v_shares, 'top_up_cents', v_top, 'floor_for_work_done_cents', v_fair, 'minutes', v_min, 'miles', round(v_miles, 2)),
    case when v_new is null then 'nothing_held' else 'waiting' end, app_private.actor_id()) returning id into v_id;
  if cardinality(v_open) > 0 then perform app_private.request_replan(r.territory_id, 'route_rescued'); end if;
  perform app_private.audit(app_private.platform_org_id(), 'route.rescued', 'route', p_route::text, null, jsonb_build_object('reason', v_reason, 'new_route', v_new, 'held', cardinality(v_held), 'sent_back', cardinality(v_open), 'paid_cents', v_shares + v_top));
  perform app_private.emit('route.rescued', null, p_route::text, jsonb_build_object('courier', r.courier_user_id, 'new_route', v_new, 'held', cardinality(v_held), 'sent_back', cardinality(v_open)));
  return jsonb_build_object('id', v_id, 'new_route', v_new, 'held', cardinality(v_held), 'sent_back', cardinality(v_open), 'paid_cents', v_shares + v_top);
end; $$;
-- Who to meet, for the two couriers of a handover and nobody else.
create function public.my_handovers() returns table (rescue_id uuid, new_route_id uuid, giving boolean, other_name text, other_phone text, place text, parcels int, paid_cents int, taken boolean)
language sql stable security definer set search_path = '' as $$
  select x.id, x.new_route_id, x.from_courier = (select auth.uid()), coalesce(p.display_name, 'the other courier'), p.phone, x.place_address || coalesce(', ' || x.place_postal_code, ''), x.held, case when x.from_courier = (select auth.uid()) then x.paid_cents end, r.courier_user_id is not null
    from public.route_rescues x join public.routes r on r.id = x.new_route_id
    left join public.profiles p on p.id = case when x.from_courier = (select auth.uid()) then r.courier_user_id else x.from_courier end
   where x.status = 'waiting' and (select auth.uid()) in (x.from_courier, r.courier_user_id) $$;

-- ---------------------------------------------------------------- B130: what real days say about the plan
create function public.plan_and_reality(p_days int default 28) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare pr jsonb := (public.active_policy('merchant_pricing')).params; v jsonb; v_from timestamptz := now() - make_interval(days => least(greatest(p_days, 7), 90)); v_speed numeric; v_legs int; v_service numeric; v_stops int; v_late numeric; v_drops int;
  v_now_speed numeric := (pr->>'avg_speed_mph')::numeric; v_now_service numeric := (pr->>'service_minutes_per_stop')::numeric; v_now_risk int := (app_private.setting('promise')->>'risk_minutes')::int;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform staff only');
  with s as (select x.*, lag(x.completed_at) over w pc, lag(x.lat) over w plat, lag(x.lng) over w plng from public.route_stops x join public.routes r on r.id = x.route_id
              where r.status = 'completed' and x.arrived_at >= v_from window w as (partition by x.route_id order by x.arrived_at, x.seq)),
       leg as (select app_private.road_miles(plat, plng, lat, lng) mi, extract(epoch from arrived_at - pc) / 60 m from s where pc is not null and arrived_at > pc),
       good as (select * from leg where mi >= 0.3 and m between 1 and 120),
       st as (select kind, extract(epoch from completed_at - arrived_at) / 60 m from s where completed_at >= arrived_at and completed_at - arrived_at <= interval '60 minutes'),
       late as (select greatest(0, extract(epoch from arrived_at - planned_eta) / 60) m from s where kind = 'dropoff' and planned_eta is not null and arrived_at - planned_eta < interval '6 hours')
  select (select round(sum(mi) / nullif(sum(m), 0) * 60, 1) from good), (select count(*) from good), (select round(percentile_cont(0.5) within group (order by m)::numeric, 1) from st where kind = 'dropoff'), (select count(*) from st where kind = 'dropoff'),
         (select percentile_cont(0.8) within group (order by m) from late), (select count(*) from late),
         jsonb_build_object('wait_minutes', (select round(percentile_cont(0.5) within group (order by m)::numeric, 1) from st where kind = 'pickup'), 'pickups', (select count(*) from st where kind = 'pickup'))
    into v_speed, v_legs, v_service, v_stops, v_late, v_drops, v;
  return jsonb_build_object('days', least(greatest(p_days, 7), 90), 'needed', 30, 'pickup', v, 'measures', jsonb_build_array(
    jsonb_build_object('key', 'avg_speed_mph', 'now', v_now_speed, 'real', v_speed, 'n', v_legs, 'suggest', case when v_legs >= 30 and abs(v_speed - v_now_speed) >= 0.1 * v_now_speed then least(greatest(round(v_speed), 8), 45) end),
    jsonb_build_object('key', 'service_minutes_per_stop', 'now', v_now_service, 'real', v_service, 'n', v_stops, 'suggest', case when v_stops >= 30 and abs(v_service - v_now_service) >= greatest(1, 0.1 * v_now_service) then least(greatest(round(v_service), 1), 30) end),
    jsonb_build_object('key', 'risk_minutes', 'now', v_now_risk, 'real', round(v_late), 'n', v_drops, 'suggest', case when v_drops >= 30 and abs(v_late - v_now_risk) >= 5 then least(greatest((5 * ceil(v_late / 5))::int, 15), 90) end)));
end; $$;
-- The owner takes one suggestion. Safety time changes at once; speed and time at the door change prices and courier pay, so they become a draft that is compared and put in force in Settings.
create function public.take_suggestion(p_key text, p_value numeric, p_reason text) returns text
language plpgsql security definer set search_path = '' as $$
declare m jsonb; a public.pricing_policies; d public.pricing_policies; v_before jsonb := app_private.setting('promise'); v_version text;
begin
  perform app_private.require(app_private.is_platform_role(array['owner']), 'platform owner only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  select x into m from jsonb_array_elements(public.plan_and_reality()->'measures') x where x->>'key' = p_key;
  perform app_private.require(m is not null and (m->>'suggest')::numeric = p_value, 'this suggestion is no longer current; look at the numbers again', '22023');
  if p_key = 'risk_minutes' then
    update app_private.settings set value = v_before || jsonb_build_object('risk_minutes', p_value::int), updated_at = now() where key = 'promise';
    perform app_private.audit(app_private.platform_org_id(), 'promise.changed', 'setting', 'promise', v_before, jsonb_build_object('risk_minutes', p_value::int, 'reason', trim(p_reason)));
    return 'in_force';
  end if;
  a := public.active_policy('merchant_pricing');
  select * into d from public.pricing_policies where kind = 'merchant_pricing' and status = 'draft' and version like 'real-days-%' order by created_at desc limit 1;
  v_version := 'real-days-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS');
  insert into public.pricing_policies (kind, version, status, binding, params, notes) values ('merchant_pricing', v_version, 'draft', false, a.params || coalesce((select jsonb_object_agg(k, d.params->k) from unnest(array['avg_speed_mph','service_minutes_per_stop']) k where d.params ? k), '{}') || jsonb_build_object(p_key, p_value), 'From real days (B130): ' || trim(p_reason));
  if d.id is not null then update public.pricing_policies set status = 'retired' where id = d.id; end if;
  perform app_private.audit(app_private.platform_org_id(), 'pricing_policy.suggested', 'pricing_policy', v_version, a.params, jsonb_build_object(p_key, p_value, 'reason', trim(p_reason)));
  return 'draft';
end; $$;

-- ---------------------------------------------------------------- B133: merchants apply themselves
create table public.merchant_applications (
  id uuid primary key default gen_random_uuid(), prospect_id uuid not null references public.merchant_prospects(id) on delete cascade,
  pickup_address text not null check (length(trim(pickup_address)) between 5 and 300), postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  status text not null default 'waiting' check (status in ('waiting','approved','declined')),
  reason text, decided_by uuid references auth.users(id), decided_at timestamptz, created_at timestamptz not null default now(),
  check ((status = 'waiting') = (decided_at is null)));
create unique index merchant_applications_one_waiting on public.merchant_applications (prospect_id) where status = 'waiting';
create index merchant_applications_prospect_idx on public.merchant_applications (prospect_id);
create index merchant_applications_decided_by_fk_idx on public.merchant_applications (decided_by);
alter table public.merchant_applications enable row level security;
revoke all on public.merchant_applications from anon, authenticated;
grant select on public.merchant_applications to authenticated, service_role;
create policy merchant_applications_read on public.merchant_applications for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create function public.signup_open() returns boolean language sql stable security definer set search_path = '' as $$ select app_private.switch_on('merchant_signup') $$;
create function public.submit_merchant_application(p jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.switch_on('merchant_signup'), 'sign-up is not open', '55000');
  perform app_private.require(exists (select 1 from public.check_service_availability(p->>'postal_code') x where x.serviceable), 'we do not collect in this ZIP code yet', '22023');
  perform public.submit_merchant_interest(p);                                      -- consent, volume limit and the prospect itself
  select id into v_id from public.merchant_prospects where lower(contact_email) = lower(trim(p->>'contact_email')) and stage not in ('won','lost');
  insert into public.merchant_applications (prospect_id, pickup_address, postal_code) values (v_id, trim(p->>'pickup_address'), p->>'postal_code') on conflict do nothing;
  return 'received';                                                               -- the same answer for a known address
end; $$;
create function public.decide_application(p_id uuid, p_approve boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a public.merchant_applications; m public.merchant_prospects; v jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write what you checked, or why not', '22023');
  select * into a from public.merchant_applications where id = p_id for update;
  perform app_private.require(found and a.status = 'waiting', 'this application was already decided', '22023');
  select * into m from public.merchant_prospects where id = a.prospect_id for update;
  if p_approve then
    v := public.create_partner_organization(m.business_name, 'merchant', m.contact_email, m.id);
    perform public.set_organization_verification((v->>'organization_id')::uuid, 'verified', trim(p_reason));
    insert into public.organization_locations (organization_id, label, address, postal_code, contact_name, contact_phone, created_by)
    values ((v->>'organization_id')::uuid, left(m.business_name, 60), a.pickup_address, a.postal_code, m.contact_name, m.contact_phone, (select auth.uid()));
  else
    update public.merchant_prospects set stage = 'lost', lost_reason = trim(p_reason), last_touch_at = now(), updated_at = now() where id = m.id;
  end if;
  update public.merchant_applications set status = case when p_approve then 'approved' else 'declined' end, reason = trim(p_reason), decided_by = (select auth.uid()), decided_at = now() where id = p_id;
  perform app_private.audit(app_private.platform_org_id(), 'merchant_application.' || case when p_approve then 'approved' else 'declined' end, 'merchant_application', p_id::text, null, jsonb_build_object('reason', trim(p_reason), 'organization', v->>'organization_id'));
  return coalesce(v, '{}');
end; $$;

-- ---------------------------------------------------------------- B134: is today a go?
create table public.pilot_days (
  id bigint generated always as identity primary key, day date not null, decision text not null check (decision in ('go','no_go')),
  note text not null check (length(note) between 5 and 500), checks jsonb not null, decided_by uuid not null references auth.users(id), decided_at timestamptz not null default now());
create index pilot_days_day_idx on public.pilot_days (day desc, id desc);
create index pilot_days_decided_by_fk_idx on public.pilot_days (decided_by);
alter table public.pilot_days enable row level security;
revoke all on public.pilot_days from anon, authenticated;
grant select on public.pilot_days to authenticated, service_role;
create policy pilot_days_read on public.pilot_days for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger pilot_days_append_only before update or delete on public.pilot_days for each row execute function app_private.append_only();

create function app_private.pilot_counts() returns jsonb language sql stable security definer set search_path = '' as $$
  select app_private.open_risks() || jsonb_build_object(
    'orders_today', (select count(*) from public.delivery_orders where (created_at at time zone 'America/Chicago')::date = (now() at time zone 'America/Chicago')::date and status not in ('draft','quoted','cancelled') and return_of_order_id is null),
    'waiting', (select count(*) from public.delivery_orders where status = 'ready_for_pickup' and route_id is null and coalesce(window_start, now()) < now() + interval '1 hour')) $$;
-- Which limit is passed, in words; null when none is.
create function app_private.limit_passed() returns text language sql stable security definer set search_path = '' as $$
  select case when (c->>'orders_today')::int >= (l->>'max_orders_per_day')::int then format('%s orders today, the limit is %s', c->>'orders_today', l->>'max_orders_per_day')
              when (c->>'late_now')::int > (l->>'max_late')::int then format('%s deliveries are late, the limit is %s', c->>'late_now', l->>'max_late')
              when (c->>'waiting')::int > (l->>'max_waiting')::int then format('%s orders wait for a courier, the limit is %s', c->>'waiting', l->>'max_waiting')
              when (c->>'critical_alerts')::int > 0 then 'a critical alert is open' end
    from (select app_private.pilot_counts() c, app_private.setting('intake_limits') l) x $$;
create function public.pilot_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb; v_today date := (now() at time zone 'America/Chicago')::date; v_end timestamptz := (v_today + 1)::timestamp at time zone 'America/Chicago'; v_hours numeric; v_couriers int; v_left int; v_backup boolean; i jsonb := app_private.setting('intake_restriction'); v jsonb; v_limit text;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform operations only');
  c := app_private.pilot_counts(); v_hours := app_private.courier_hours(now(), v_end); v_limit := app_private.limit_passed();
  select count(distinct a.courier_user_id) into v_couriers from public.courier_availability a join public.courier_profiles p on p.user_id = a.courier_user_id and p.status = 'active' where a.during && tstzrange(now(), v_end);
  select count(*) into v_left from public.delivery_orders where status in ('confirmed','ready_for_pickup','planned','offered') and window_end between now() and v_end;
  v_backup := exists (select 1 from public.backup_operator_designations where status = 'active' and valid_until > now());
  v := jsonb_build_array(
    jsonb_build_object('name', 'Couriers today', 'href', '/app/hours', 'state', case when v_couriers = 0 or v_left > v_hours * (app_private.setting('promise')->>'per_hour')::numeric then 'stop' when v_couriers = 1 then 'watch' else 'ok' end,
      'says', format('%s courier(s), %s hours left, %s deliveries still to assign', v_couriers, round(v_hours, 1), v_left)),
    jsonb_build_object('name', 'Backup for you', 'href', '/app/hq', 'state', case when v_backup then 'ok' else 'watch' end, 'says', case when v_backup then 'Somebody can take over' else 'Nobody can take over if you are away' end),
    jsonb_build_object('name', 'Critical alerts', 'href', '/app/health', 'state', case when (c->>'critical_alerts')::int > 0 then 'stop' else 'ok' end, 'says', format('%s open', c->>'critical_alerts')),
    jsonb_build_object('name', 'Late deliveries', 'href', '/app/ops', 'state', case when (c->>'late_now')::int > (app_private.setting('intake_limits')->>'max_late')::int then 'stop' when (c->>'late_now')::int > 0 then 'watch' else 'ok' end, 'says', format('%s past their time', c->>'late_now')),
    jsonb_build_object('name', 'Problems past their deadline', 'href', '/app/ops', 'state', case when (c->>'overdue_problems')::int > 0 then 'watch' else 'ok' end, 'says', format('%s open', c->>'overdue_problems')),
    jsonb_build_object('name', 'Money differences', 'href', '/app/finance', 'state', case when (c->>'money_differences')::int > 0 then 'watch' else 'ok' end, 'says', format('%s open', c->>'money_differences')),
    jsonb_build_object('name', 'Parcels to hand over', 'href', '/app/ops', 'state', case when exists (select 1 from public.route_rescues where status = 'waiting') then 'watch' else 'ok' end, 'says', format('%s waiting', (select coalesce(sum(held), 0) from public.route_rescues where status = 'waiting'))),
    jsonb_build_object('name', 'Limits for new orders', 'href', '/app/settings', 'state', case when v_limit is null then 'ok' when app_private.switch_on('intake_limits') then 'stop' else 'watch' end, 'says', coalesce(v_limit, format('%s of %s orders today', c->>'orders_today', app_private.setting('intake_limits')->>'max_orders_per_day'))));
  return jsonb_build_object('day', v_today, 'checks', v, 'advice', case when exists (select 1 from jsonb_array_elements(v) x where x->>'state' = 'stop') then 'no_go' else 'go' end, 'intake', i,
    'go_live_items_open', c->'go_live_items_open', 'limits_on', app_private.switch_on('intake_limits'),
    'decision', (select jsonb_build_object('decision', d.decision, 'note', d.note, 'at', d.decided_at, 'by', p.display_name) from public.pilot_days d left join public.profiles p on p.id = d.decided_by where d.day = v_today order by d.id desc limit 1));
end; $$;
-- A no-go pauses new orders; a go opens them again if this page or a limit had paused them. Booked orders go on either way.
create function public.decide_pilot_day(p_go boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare s jsonb; i jsonb := app_private.setting('intake_restriction'); v_note text := trim(coalesce(p_note, '')); v_uid uuid := (select auth.uid());
begin
  perform app_private.require(app_private.is_platform_role(array['owner']) or app_private.has_delegation(v_uid, 'intake_control'), 'platform owner or delegated backup only', '42501');
  perform app_private.assert_privileged_session();
  s := public.pilot_status();
  perform app_private.require(length(v_note) between case when p_go and s->>'advice' = 'no_go' then 15 else 5 end and 500, case when p_go and s->>'advice' = 'no_go' then 'something says stop: write in a sentence why you go anyway' else 'write a short note' end, '22023');
  insert into public.pilot_days (day, decision, note, checks, decided_by) values ((s->>'day')::date, case when p_go then 'go' else 'no_go' end, v_note, s->'checks', v_uid);
  if not p_go and not coalesce((i->>'active')::boolean, false) then perform app_private.set_intake_restriction(true, 'no deliveries are taken today', 'pilot_page', null);
  elsif p_go and coalesce((i->>'active')::boolean, false) and i->>'set_by' in ('pilot_page','limit') then perform app_private.set_intake_restriction(false, v_note, 'pilot_page', null); end if;
  perform app_private.audit(app_private.platform_org_id(), 'pilot_day.' || case when p_go then 'go' else 'no_go' end, 'pilot_day', s->>'day', null, jsonb_build_object('note', v_note, 'advice', s->>'advice'));
end; $$;
create function public.set_intake_limits(p jsonb, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb := app_private.setting('intake_limits'); v jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  v := jsonb_build_object('max_orders_per_day', (p->>'max_orders_per_day')::int, 'max_waiting', (p->>'max_waiting')::int, 'max_late', (p->>'max_late')::int);
  perform app_private.require((v->>'max_orders_per_day')::int between 1 and 1000 and (v->>'max_waiting')::int between 1 and 200 and (v->>'max_late')::int between 0 and 100, 'these limits are out of range', '22023');
  update app_private.settings set value = v, updated_at = now() where key = 'intake_limits';
  perform app_private.audit(app_private.platform_org_id(), 'intake_limits.changed', 'setting', 'intake_limits', v_before, v || jsonb_build_object('reason', trim(p_reason)));
end; $$;
select pg_temp.patch_b126('app_private.enforce_intake_restriction()', 'new orders are paused while operations are unstaffed (%)', 'new orders are paused (%)');

-- Every minute or so: requests nobody answered, positions nobody needs, and limits that were passed or are fine again.
create function public.pilot_sweep() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a record; v_expired int := 0; v_gone int; i jsonb := app_private.setting('intake_restriction'); v_on boolean := app_private.switch_on('intake_limits'); v_limit text; v_intake text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  for a in update public.route_additions x set status = 'expired', responded_at = now() from public.delivery_orders d where d.id = x.order_id and x.status = 'open' and x.expires_at <= now() returning d.territory_id loop
    v_expired := v_expired + 1; perform app_private.request_replan(a.territory_id, 'addition_expired');
  end loop;
  delete from public.courier_positions where at < now() - interval '2 hours';
  get diagnostics v_gone = row_count;
  v_limit := case when v_on then app_private.limit_passed() end;
  if v_limit is not null and not coalesce((i->>'active')::boolean, false) then perform app_private.set_intake_restriction(true, v_limit, 'limit', null); v_intake := 'paused';
  elsif v_limit is null and coalesce((i->>'active')::boolean, false) and i->>'set_by' = 'limit' and (not v_on or (i->>'since')::timestamptz < now() - interval '15 minutes') then
    perform app_private.set_intake_restriction(false, 'back under the limits', 'limit', null); v_intake := 'opened'; end if;
  return jsonb_build_object('expired', v_expired, 'positions_deleted', v_gone, 'intake', v_intake);
end; $$;

-- ---------------------------------------------------------------- who may call what
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app_private' and p.proname in
    ('apply_route_addition','stop_miles','time_fill','retime_route','stamp_stop','forget_position','expected_arrivals','keep_rescued_parcels','pilot_counts','limit_passed') loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in
    ('answer_route_addition','addition_stops','person_name','delivery_time_options','time_price','move_order_time','set_time_prices','share_position','stop_sharing','set_pickup_ready','pickup_waits','rescue_route','my_handovers',
     'plan_and_reality','take_suggestion','decide_application','pilot_status','decide_pilot_day','set_intake_limits') loop
    execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f);
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('propose_route_addition','pilot_sweep') loop
    execute format('revoke all on function %s from public, anon, authenticated', f); execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
revoke all on function public.signup_open(), public.submit_merchant_application(jsonb) from public;
grant execute on function public.signup_open(), public.submit_merchant_application(jsonb) to anon, authenticated, service_role;
grant execute on function public.time_price(timestamptz, timestamptz, uuid), public.delivery_time_options(int), public.rescue_route(uuid, text, jsonb) to service_role;
