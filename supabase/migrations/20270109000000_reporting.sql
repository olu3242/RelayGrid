-- Reporting: one set of tables for the Insights page and for outside tools such as Power BI, so their numbers agree.
-- The tables hold no customer name, phone, address, note or coordinate; a courier is a code. The outside feed has its own switch, off.
create function pg_temp.patch_reporting(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;
select pg_temp.patch_reporting('public.set_switch(text,boolean,text)', $q$'pickup_photo','tracking_photo')$q$, $q$'pickup_photo','tracking_photo','report_feed')$q$);
select pg_temp.patch_reporting('public.control_status()', $q$'pickup_photo','tracking_photo']) k)$q$, $q$'pickup_photo','tracking_photo','report_feed']) k)$q$);
select pg_temp.patch_reporting('public.features_on()', $q$'pickup_readiness','pickup_photo']$q$, $q$'pickup_readiness','pickup_photo','report_feed']$q$);

-- ---------------------------------------------------------------- the tables
create function app_private.courier_code(p_user uuid) returns text language sql immutable set search_path = '' as $$ select 'C-' || upper(left(md5('relaygrid-courier:' || p_user::text), 8)) $$;

-- An order counts once it was booked (confirmed). Returns are not deliveries. Days and times are San Antonio's. Same rules as the weekly report.
create function app_private.report_deliveries(p_from date, p_to date) returns table (delivery_id uuid, merchant_id uuid, courier_id text, route_id uuid, status text, outcome text, source text, service_level text,
  pickup_zip text, dropoff_zip text, packages int, price_cents int, booked_at timestamp, promised_by timestamp, delivered_at timestamp, first_failed_at timestamp, failed_attempts int, on_time boolean, rating int)
language sql stable security definer set search_path = '' as $$
  with w as (select p_from::timestamp at time zone 'America/Chicago' f, (p_to + 1)::timestamp at time zone 'America/Chicago' t),
  near as (select distinct e.order_id from public.order_events e, w where e.event = 'status_changed' and e.to_status in ('confirmed','delivered','failed') and e.created_at >= w.f and e.created_at < w.t),
  ev as (select e.order_id, min(e.created_at) filter (where e.to_status = 'confirmed') booked, min(e.created_at) filter (where e.to_status = 'delivered') done,
           min(e.created_at) filter (where e.to_status = 'failed') failed, count(*) filter (where e.to_status = 'failed')::int fails
           from public.order_events e join near using (order_id) where e.event = 'status_changed' group by 1)
  select d.id, d.organization_id, app_private.courier_code(r.courier_user_id), d.route_id, d.status,
    case when ev.done is not null then 'delivered' when d.status = 'cancelled' then 'cancelled' when d.status in ('failed','return_required','returned') then 'failed' else 'open' end,
    d.source, d.service_level, d.pickup_postal_code, d.dropoff_postal_code, d.package_count, d.quoted_price_cents,
    coalesce(ev.booked, d.created_at) at time zone 'America/Chicago', d.window_end at time zone 'America/Chicago', ev.done at time zone 'America/Chicago', ev.failed at time zone 'America/Chicago', ev.fails,
    case when ev.done is not null and d.window_end is not null then ev.done <= d.window_end end,
    (select f.rating from public.delivery_feedback f where f.order_id = d.id order by f.created_at desc limit 1)
  from ev join public.delivery_orders d on d.id = ev.order_id left join public.routes r on r.id = d.route_id where d.return_of_order_id is null $$;

create function app_private.report_routes(p_from date, p_to date) returns table (route_id uuid, courier_id text, completed_at timestamp, deliveries int, planned_minutes int, miles numeric, revenue_cents int, courier_pay_cents int, variable_costs_cents int, margin_cents int, courier_net_cents int)
language sql stable security definer set search_path = '' as $$
  select r.id, app_private.courier_code(r.courier_user_id), r.updated_at at time zone 'America/Chicago', (select count(*)::int from public.route_stops s where s.route_id = r.id and s.kind = 'dropoff'),
    (o.economics->'metrics'->>'est_minutes')::int, r.total_miles::numeric, r.revenue_cents::int, r.courier_pay_cents::int, r.variable_costs_cents::int, (r.revenue_cents - r.courier_pay_cents - r.variable_costs_cents)::int,
    (r.courier_pay_cents - (o.economics->'metrics'->>'guaranteed_pay_cents')::int + (o.economics->'metrics'->>'est_net_cents')::int)::int
  from public.routes r join public.route_offers o on o.route_id = r.id and o.status = 'accepted' and o.courier_user_id = r.courier_user_id
  where r.status = 'completed' and r.updated_at >= p_from::timestamp at time zone 'America/Chicago' and r.updated_at < (p_to + 1)::timestamp at time zone 'America/Chicago' $$;

-- ---------------------------------------------------------------- the Insights page: a period and the one before it
create function public.insights(p_days int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_to date := (now() at time zone 'America/Chicago')::date; v_from date; v_prev date; v jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','finance']), 'platform owner, admin or finance only');
  perform app_private.require(p_days in (7, 28, 91, 364), 'choose 7, 28, 91 or 364 days', '22023');
  v_from := v_to - p_days + 1; v_prev := v_from - p_days;
  with d as materialized (select * from app_private.report_deliveries(v_prev, v_to)), r as materialized (select * from app_private.report_routes(v_prev, v_to)),
  now_d as (select * from d where delivered_at >= v_from and delivered_at < v_to + 1),
  days as (select g::date as day from generate_series(v_prev, v_to, interval '1 day') g),
  b as (select booked_at::date as day, count(*) n from d group by 1), f as (select first_failed_at::date as day, count(*) n from d group by 1),
  x as (select delivered_at::date as day, count(*) n, count(*) filter (where on_time is not null) timed, count(*) filter (where on_time) good from d group by 1),
  m as (select completed_at::date as day, count(*) n, sum(deliveries) drops, sum(planned_minutes) as minutes, sum(revenue_cents) revenue, sum(courier_pay_cents) pay, sum(variable_costs_cents) as variable, sum(courier_net_cents) net from r group by 1)
  select jsonb_build_object('from', v_from, 'to', v_to, 'days', p_days, 'targets', app_private.setting('report_targets'),
    'daily', (select jsonb_agg(jsonb_build_object('day', day, 'booked', coalesce(b.n, 0), 'delivered', coalesce(x.n, 0), 'failed', coalesce(f.n, 0), 'timed', coalesce(x.timed, 0), 'on_time', coalesce(x.good, 0), 'routes', coalesce(m.n, 0),
       'drops', coalesce(m.drops, 0), 'minutes', coalesce(m.minutes, 0), 'revenue', coalesce(m.revenue, 0), 'pay', coalesce(m.pay, 0), 'variable', coalesce(m.variable, 0), 'net', coalesce(m.net, 0)) order by day)
       from days left join b using (day) left join x using (day) left join f using (day) left join m using (day)),
    'merchants', (select coalesce(jsonb_agg(to_jsonb(q) order by q.delivered desc, q.name), '[]') from (select o.name, count(*) delivered, count(*) filter (where on_time is not null) timed, count(*) filter (where on_time) on_time, coalesce(sum(n.price_cents), 0) sold
       from now_d n join public.organizations o on o.id = n.merchant_id group by o.id, o.name) q),
    'zips', (select coalesce(jsonb_agg(to_jsonb(q) order by q.delivered desc, q.zip), '[]') from (select coalesce(dropoff_zip, 'none') zip, count(*) delivered, count(*) filter (where on_time is not null) timed, count(*) filter (where on_time) on_time from now_d group by 1) q),
    'hours', (select coalesce(jsonb_agg(to_jsonb(q)), '[]') from (select extract(isodow from delivered_at)::int dow, extract(hour from delivered_at)::int as hour, count(*) n from now_d group by 1, 2) q),
    'open', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from public.delivery_orders where return_of_order_id is null and status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff','on_hold') group by 1) q)) into v;
  return v;
end; $$;

-- ---------------------------------------------------------------- keys for outside tools: read-only, revocable, only the hash is kept
create table app_private.report_keys (
  id uuid primary key default gen_random_uuid(), name text not null check (length(trim(name)) between 2 and 60), key_hash bytea not null unique, hint text not null,
  created_by uuid not null references auth.users(id), created_at timestamptz not null default now(), last_used_at timestamptz, revoked_at timestamptz);
create index report_keys_created_by_fk_idx on app_private.report_keys (created_by);
alter table app_private.report_keys enable row level security;

create function public.create_report_key(p_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_key text := 'rgr_' || encode(extensions.gen_random_bytes(24), 'hex'); v_id uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(app_private.switch_on('report_feed'), 'turn on “Reports for Power BI” in Settings first', '55000');
  perform app_private.require(length(trim(coalesce(p_name, ''))) between 2 and 60, 'give the key a name of 2 to 60 characters', '22023');
  perform pg_advisory_xact_lock(hashtext('relaygrid:report_keys'));
  perform app_private.require((select count(*) from app_private.report_keys where revoked_at is null) < 5, 'five keys are in use: turn one off first', '22023');
  insert into app_private.report_keys (name, key_hash, hint, created_by) values (trim(p_name), extensions.digest(v_key, 'sha256'), right(v_key, 4), (select auth.uid())) returning id into v_id;
  perform app_private.audit(app_private.platform_org_id(), 'report_key.created', 'report_key', v_id::text, null, jsonb_build_object('name', trim(p_name)));
  return v_key;
end; $$;
create function public.list_report_keys() returns table (id uuid, name text, hint text, created_at timestamptz, last_used_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select k.id, k.name, k.hint, k.created_at, k.last_used_at from app_private.report_keys k where k.revoked_at is null and app_private.is_platform_role(array['owner','admin']) order by k.created_at $$;
create function public.revoke_report_key(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  update app_private.report_keys set revoked_at = now() where id = p_id and revoked_at is null;
  perform app_private.require(found, 'key not found', 'P0002');
  perform app_private.audit(app_private.platform_org_id(), 'report_key.revoked', 'report_key', p_id::text);
end; $$;

-- A key ends with the access of the person who made it, and while the switch is off.
create function public.use_report_key(p_hash text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('report_feed') then return null; end if;
  select k.id into v_id from app_private.report_keys k join public.profiles p on p.id = k.created_by and p.account_status = 'active'
    where k.key_hash = decode(p_hash, 'hex') and k.revoked_at is null and exists (select 1 from public.organization_memberships m where m.user_id = k.created_by and m.organization_id = app_private.platform_org_id() and m.status = 'active' and m.role in ('owner','admin'));
  if v_id is null then return null; end if;
  update app_private.report_keys set last_used_at = now() where id = v_id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return v_id;
end; $$;

create function public.report_rows(p_table text, p_from date, p_to date, p_limit int, p_offset int default 0) returns setof jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform app_private.require(p_from <= p_to and p_to - p_from <= 1100, 'from and to must be at most three years apart', '22023');
  case p_table
    when 'deliveries' then return query select to_jsonb(d) from app_private.report_deliveries(p_from, p_to) d order by d.booked_at, d.delivery_id limit p_limit offset p_offset;
    when 'routes' then return query select to_jsonb(r) from app_private.report_routes(p_from, p_to) r order by r.completed_at, r.route_id limit p_limit offset p_offset;
    when 'merchants' then return query select jsonb_build_object('merchant_id', o.id, 'merchant', o.name, 'status', o.status, 'joined_on', (o.created_at at time zone 'America/Chicago')::date) from public.organizations o where o.kind in ('merchant','enterprise') order by o.created_at, o.id limit p_limit offset p_offset;
    when 'couriers' then return query select jsonb_build_object('courier_id', app_private.courier_code(c.user_id), 'status', c.status, 'vehicle', c.vehicle_type, 'fleet', case when o.kind = 'platform' then null else o.name end, 'is_founder', c.is_founder)
      from public.courier_profiles c left join public.organizations o on o.id = c.organization_id order by 1 limit p_limit offset p_offset;
    when 'dates' then return query select jsonb_build_object('date', g::date, 'week_start', date_trunc('week', g)::date, 'month_start', date_trunc('month', g)::date, 'weekday', to_char(g, 'FMDay'), 'weekday_number', extract(isodow from g)::int) from generate_series(p_from, p_to, interval '1 day') g limit p_limit offset p_offset;
    else perform app_private.require(false, 'there is no such table', 'P0002');
  end case;
end; $$;
insert into app_private.rate_limit_policies (scope, max_hits, window_seconds, note) values ('report_key', 60, 60, 'requests with one report key') on conflict do nothing;

revoke all on function app_private.report_deliveries(date, date), app_private.report_routes(date, date), app_private.courier_code(uuid) from public, anon, authenticated;
revoke all on function public.insights(int), public.create_report_key(text), public.list_report_keys(), public.revoke_report_key(uuid), public.use_report_key(text), public.report_rows(text, date, date, int, int) from public, anon, authenticated;
grant execute on function public.insights(int), public.create_report_key(text), public.list_report_keys(), public.revoke_report_key(uuid) to authenticated;
grant execute on function public.use_report_key(text), public.report_rows(text, date, date, int, int) to service_role;
