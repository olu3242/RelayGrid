-- B73 (L32): capacity-aware, event-driven dispatch.
--  * dispatch_holds: a courier is held for one proposed route while its offer is open; one active hold per courier and per
--    route (unique indexes make concurrent planners safe), holds expire, and offers to anyone else are refused while it holds.
--  * replan_requests: dispatch events (order ready, courier available, route completed, offer declined or expired, merchant
--    delay, capacity change, cancellation, delivery exception) coalesce into one pending request per territory; the worker
--    claims it when capacity_dispatch_mode = 'auto' (default 'off': operations plan by hand; requests stay visible).
--  * dispatch_courier_states: predicted free time and position per courier (end of the current route, else home).
-- Compensation floors, the economics gate, offer acceptance and custody are unchanged.

insert into app_private.settings (key, value) values ('capacity_dispatch_mode', '"off"'), ('dispatch_hold_minutes', '10')
on conflict (key) do nothing;

create table public.dispatch_holds (
  id uuid primary key default gen_random_uuid(),
  route_id uuid not null references public.routes(id) on delete cascade,
  courier_user_id uuid not null references public.courier_profiles(user_id),
  territory_id uuid not null references public.territories(id),
  expires_at timestamptz not null,
  status text not null default 'active' check (status in ('active','consumed','released','expired')),
  close_reason text,
  created_at timestamptz not null default now(), closed_at timestamptz
);
create unique index dispatch_holds_one_per_courier on public.dispatch_holds(courier_user_id) where status = 'active';
create unique index dispatch_holds_one_per_route on public.dispatch_holds(route_id) where status = 'active';
create index dispatch_holds_territory_idx on public.dispatch_holds(territory_id);
create index dispatch_holds_route_idx on public.dispatch_holds(route_id);
create index dispatch_holds_courier_idx on public.dispatch_holds(courier_user_id);
alter table public.dispatch_holds enable row level security;
revoke all on public.dispatch_holds from anon, authenticated;
grant select on public.dispatch_holds to authenticated;
create policy dispatch_holds_ops_read on public.dispatch_holds for select to authenticated using (app_private.is_platform_staff());
create policy dispatch_holds_self_read on public.dispatch_holds for select to authenticated using (courier_user_id = (select auth.uid()));

create or replace function public.expire_dispatch_holds() returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  update public.dispatch_holds set status = 'expired', closed_at = now(), close_reason = 'hold expired'
   where status = 'active' and expires_at <= now();
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

create or replace function public.hold_courier_for_route(p_route uuid, p_courier uuid, p_minutes int default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes; v_id uuid; v_min int := coalesce(p_minutes, (app_private.setting('dispatch_hold_minutes'))::int, 10);
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  perform app_private.require(v_min between 1 and 60, 'hold must be 1-60 minutes', '22023');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found, 'route not found', 'P0002');
  perform app_private.require(v_r.status = 'planned' and v_r.courier_user_id is null, 'only an unassigned planned route can be held', '22023');
  perform app_private.require(exists (select 1 from public.courier_profiles where user_id = p_courier and status = 'active'), 'courier is not active', '22023');
  perform public.expire_dispatch_holds();
  begin
    insert into public.dispatch_holds (route_id, courier_user_id, territory_id, expires_at)
    values (p_route, p_courier, v_r.territory_id, now() + make_interval(mins => v_min)) returning id into v_id;
  exception when unique_violation then
    raise exception 'courier or route already held' using errcode = '23505';
  end;
  return v_id;
end; $$;

-- While a hold is active, the route is offered only to its courier, and that courier is offered nothing else.
create or replace function app_private.enforce_dispatch_hold() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.dispatch_holds h where h.status = 'active' and h.expires_at > now()
              and ((h.route_id = new.route_id and h.courier_user_id <> new.courier_user_id)
                or (h.courier_user_id = new.courier_user_id and h.route_id <> new.route_id))) then
    raise exception 'route or courier is held for another dispatch' using errcode = '55006';
  end if;
  return new;
end; $$;
create trigger route_offers_dispatch_hold before insert on public.route_offers for each row execute function app_private.enforce_dispatch_hold();

-- Holds close with the route: consumed when its courier accepts, released when anyone else does or the route ends;
-- a declined offer releases the hold at once (declining is never penalized; the courier is simply free again).
create or replace function app_private.close_dispatch_holds() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'routes' then
    if new.status = 'assigned' and old.status <> 'assigned' then
      update public.dispatch_holds set status = case when courier_user_id = new.courier_user_id then 'consumed' else 'released' end,
             closed_at = now(), close_reason = 'route assigned' where route_id = new.id and status = 'active';
    elsif new.status in ('cancelled','completed') and old.status <> new.status then
      update public.dispatch_holds set status = 'released', closed_at = now(), close_reason = 'route ' || new.status where route_id = new.id and status = 'active';
    end if;
  elsif new.status = 'rejected' and old.status = 'open' then
    update public.dispatch_holds set status = 'released', closed_at = now(), close_reason = 'offer declined'
     where route_id = new.route_id and courier_user_id = new.courier_user_id and status = 'active';
  end if;
  return null;
end; $$;
create trigger routes_close_dispatch_holds after update of status on public.routes for each row execute function app_private.close_dispatch_holds();
create trigger route_offers_close_dispatch_holds after update of status on public.route_offers for each row execute function app_private.close_dispatch_holds();

-- Replan queue ---------------------------------------------------------------------------------------------------
create table public.replan_requests (
  id uuid primary key default gen_random_uuid(),
  territory_id uuid not null references public.territories(id),
  reasons text[] not null,
  status text not null default 'pending' check (status in ('pending','processing','done','failed')),
  requested_at timestamptz not null default now(), last_reason_at timestamptz not null default now(),
  claimed_at timestamptz, claimed_by text, completed_at timestamptz, attempts int not null default 0,
  result jsonb
);
create unique index replan_requests_one_pending on public.replan_requests(territory_id) where status = 'pending';
create index replan_requests_status_idx on public.replan_requests(status, requested_at);
alter table public.replan_requests enable row level security;
revoke all on public.replan_requests from anon, authenticated;
grant select on public.replan_requests to authenticated;
create policy replan_requests_ops_read on public.replan_requests for select to authenticated using (app_private.is_platform_staff());

create or replace function app_private.request_replan(p_territory uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_territory is null then return; end if;
  insert into public.replan_requests (territory_id, reasons) values (p_territory, array[p_reason])
  on conflict (territory_id) where status = 'pending' do update
    set reasons = case when p_reason = any(public.replan_requests.reasons) then public.replan_requests.reasons
                       else public.replan_requests.reasons || p_reason end,
        last_reason_at = now();
end; $$;
revoke all on function app_private.request_replan(uuid, text) from public;

create or replace function app_private.replan_on_event() returns trigger
language plpgsql security definer set search_path = '' as $$
declare t uuid;
begin
  -- the planner's own changes (releasing or refusing its routes) are not new events: no self-triggered replan loop
  if current_setting('app.replan_suppress', true) = 'on' then return null; end if;
  case tg_table_name
  when 'delivery_orders' then
    if new.status is distinct from old.status then
      if new.status = 'ready_for_pickup' then perform app_private.request_replan(new.territory_id, 'order_ready');
      elsif new.status = 'cancelled' and old.status in ('ready_for_pickup','planned','assigned') then perform app_private.request_replan(new.territory_id, 'cancellation');
      end if;
    end if;
  when 'routes' then
    if new.status is distinct from old.status and new.status in ('completed','cancelled') then
      perform app_private.request_replan(new.territory_id, 'route_' || new.status);
    end if;
  when 'route_offers' then
    if new.status is distinct from old.status and new.status in ('rejected','expired') then
      perform app_private.request_replan((select territory_id from public.routes where id = new.route_id), case when new.status = 'rejected' then 'offer_declined' else 'offer_expired' end);
    end if;
  when 'exceptions' then
    perform app_private.request_replan((select territory_id from public.delivery_orders where id = new.order_id),
      case when new.kind = 'merchant_not_ready' then 'merchant_delay' else 'delivery_exception' end);
  when 'courier_availability' then
    for t in select id from public.territories where status in ('pilot','active') loop perform app_private.request_replan(t, 'courier_available'); end loop;
  when 'courier_profiles' then
    if (new.status, new.capacity_parcels, new.max_weight_grams) is distinct from (old.status, old.capacity_parcels, old.max_weight_grams) then
      for t in select id from public.territories where status in ('pilot','active') loop perform app_private.request_replan(t, 'capacity_change'); end loop;
    end if;
  end case;
  return null;
end; $$;
create trigger delivery_orders_replan after update of status on public.delivery_orders for each row execute function app_private.replan_on_event();
create trigger routes_replan after update of status on public.routes for each row execute function app_private.replan_on_event();
create trigger route_offers_replan after update of status on public.route_offers for each row execute function app_private.replan_on_event();
create trigger exceptions_replan after insert on public.exceptions for each row when (new.order_id is not null) execute function app_private.replan_on_event();
create trigger courier_availability_replan after insert on public.courier_availability for each row execute function app_private.replan_on_event();
create trigger courier_profiles_replan after update on public.courier_profiles for each row execute function app_private.replan_on_event();

-- The worker claims one request (a stale claim is reclaimed after 5 minutes: at-least-once, the planner is idempotent).
create or replace function public.claim_replan_request(p_worker text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.replan_requests;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  select * into r from public.replan_requests
   where status = 'pending' or (status = 'processing' and claimed_at < now() - interval '5 minutes')
   order by requested_at limit 1 for update skip locked;
  if not found then return null; end if;
  -- a newer pending request for the territory absorbs a reclaimed one, keeping one pending per territory
  update public.replan_requests set status = 'processing', claimed_at = now(), claimed_by = p_worker, attempts = attempts + 1 where id = r.id;
  return jsonb_build_object('id', r.id, 'territory_id', r.territory_id, 'reasons', to_jsonb(r.reasons), 'attempts', r.attempts + 1);
end; $$;

create or replace function public.complete_replan_request(p_id uuid, p_ok boolean, p_result jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  update public.replan_requests set status = case when p_ok then 'done' when attempts >= 3 then 'failed' else 'pending' end,
         completed_at = case when p_ok or attempts >= 3 then now() end, result = p_result
   where id = p_id and status = 'processing';
  -- returning to pending can collide with a newer pending request: fold this one into it
  exception when unique_violation then
    update public.replan_requests p set reasons = (select array_agg(distinct x) from unnest(p.reasons || (select reasons from public.replan_requests where id = p_id)) x)
     where p.territory_id = (select territory_id from public.replan_requests where id = p_id) and p.status = 'pending';
    update public.replan_requests set status = 'done', completed_at = now(), result = coalesce(p_result, '{}') || '{"merged":true}' where id = p_id;
end; $$;

-- Courier states for the planner: active, eligible couriers whose availability covers now or starts within the hour.
create or replace function public.dispatch_courier_states() returns table (user_id uuid, lat numeric, lng numeric, free_at timestamptz, shift_end timestamptz,
  capacity_parcels int, max_weight_grams int, held boolean, position_source text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  return query
  with cur as (
    select distinct on (r.courier_user_id) r.courier_user_id, s.lat, s.lng,
           greatest(now(), coalesce((select max(s2.planned_eta) from public.route_stops s2 where s2.route_id = r.id), r.planned_start + make_interval(mins => r.est_minutes))) free_at
      from public.routes r join public.route_stops s on s.route_id = r.id
     where r.status in ('assigned','in_progress') and s.seq = (select max(seq) from public.route_stops x where x.route_id = r.id)
     order by r.courier_user_id, r.planned_start desc)
  select cp.user_id, coalesce(cur.lat, cp.home_lat), coalesce(cur.lng, cp.home_lng), coalesce(cur.free_at, greatest(now(), lower(a.during))), upper(a.during),
         cp.capacity_parcels, cp.max_weight_grams,
         exists (select 1 from public.dispatch_holds h where h.courier_user_id = cp.user_id and h.status = 'active' and h.expires_at > now()),
         case when cur.lat is not null then 'end_of_current_route' when cp.home_lat is not null then 'home' else 'unknown' end
    from public.courier_profiles cp
    join public.courier_availability a on a.courier_user_id = cp.user_id and upper(a.during) > now() and lower(a.during) < now() + interval '1 hour'
    left join cur on cur.courier_user_id = cp.user_id
   where cp.status = 'active' and app_private.courier_eligible(cp.user_id, now())
     and (cur.lat is not null or cp.home_lat is not null);
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.expire_dispatch_holds()', 'public.hold_courier_for_route(uuid,uuid,int)', 'public.complete_replan_request(uuid,boolean,jsonb)',
    'public.dispatch_courier_states()']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  revoke all on function public.claim_replan_request(text) from public, anon, authenticated;
  grant execute on function public.claim_replan_request(text) to service_role;
end $$;
