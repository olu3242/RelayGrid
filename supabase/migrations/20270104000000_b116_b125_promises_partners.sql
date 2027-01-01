-- B116-B125: delivery times we can keep, late risk, courier shifts, safe payouts, provider matching, complete recipient
-- updates, a connection for merchants' own systems, and a weekly report. Everything that changes what happens today is off.

-- A few long functions change in one line each. Patching them keeps the rest exactly as reviewed; a missing line stops the migration.
create function pg_temp.patch(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

-- ---------------------------------------------------------------- new switches
select pg_temp.patch('public.set_switch(text,boolean,text)', $q$'screening_test','payouts_test')$q$, $q$'screening_test','payouts_test','delivery_promise','late_control','merchant_api','merchant_webhooks','weekly_report')$q$);
select pg_temp.patch('public.control_status()', $q$'screening_test','payouts_test']) k),$q$,
  $q$'screening_test','payouts_test','delivery_promise','late_control','merchant_api','merchant_webhooks','weekly_report']) k),
    'promise', app_private.setting('promise'),$q$);
select pg_temp.patch('public.features_on()', $q$'screening_test','payouts_test']$q$, $q$'screening_test','payouts_test','delivery_promise','merchant_api','merchant_webhooks']$q$);
insert into app_private.settings (key, value) values ('promise', '{"per_hour": 1.5, "risk_minutes": 30}'),
  ('report_targets', '{"on_time_pct": 95, "deliveries_per_hour": 3, "margin_pct": 10, "courier_net_hour_cents": 2000}') on conflict (key) do nothing;

-- ---------------------------------------------------------------- B116: promise only what the couriers on shift can do
-- Deliveries booked and not finished, and how many hours couriers published. Both are for the whole company: a courier is not tied to an area.
create function app_private.booked_windows(p_except uuid default null) returns table (s timestamptz, e timestamptz)
language sql stable security definer set search_path = '' as $$
  select coalesce(window_start, window_end - interval '2 hours'), window_end from public.delivery_orders
   where window_end > now() and id is distinct from p_except
     and status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff','on_hold') $$;
create function app_private.courier_hours(p_from timestamptz, p_to timestamptz) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(extract(epoch from least(upper(a.during), p_to) - greatest(lower(a.during), p_from, now())) / 3600), 0)
    from public.courier_availability a join public.courier_profiles c on c.user_id = a.courier_user_id and c.status = 'active'
     and coalesce(c.eligibility_expires_on, current_date) >= (lower(a.during) at time zone 'America/Chicago')::date
   where a.during && tstzrange(greatest(p_from, now()), greatest(p_to, now())) $$;

/* A time fits when, for every span of time around it, the deliveries that must be done inside that span are no more than the
   couriers on shift can do in it. Same rule as src/domains/dispatch/promise.ts; spans longer than a working day add nothing. */
create function app_private.promise_fits(p_start timestamptz, p_end timestamptz, p_except uuid default null) returns boolean
language sql stable security definer set search_path = '' as $$
  with b as materialized (select s, e from app_private.booked_windows(p_except) where s > p_start - interval '14 hours' and e < p_end + interval '14 hours'),
       f as (select p_start t union select s from b where s < p_start), u as (select p_end t union select e from b where e > p_end)
  select not exists (select 1 from f cross join u
     where (select count(*) from b where b.s >= f.t and b.e <= u.t) + 1 > (app_private.setting('promise')->>'per_hour')::numeric * app_private.courier_hours(f.t, u.t)) $$;

-- Two-hour times that still fit, from half an hour ahead, for three days.
create function app_private.free_times(p_limit int, p_except uuid default null) returns table (starts_at timestamptz, ends_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare t timestamptz; v_n int := 0;
begin
  for t in select x from generate_series(date_trunc('hour', now()) + interval '1 hour', now() + interval '3 days', interval '1 hour') x
            where (x at time zone 'America/Chicago')::time between '07:00' and '19:00' loop
    exit when v_n >= p_limit;
    if app_private.courier_hours(t, t + interval '2 hours') > 0 and app_private.promise_fits(t, t + interval '2 hours', p_except) then
      starts_at := t; ends_at := t + interval '2 hours'; v_n := v_n + 1; return next;
    end if;
  end loop;
end; $$;

create function public.free_delivery_times(p_limit int default 6) returns table (starts_at timestamptz, ends_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select f.* from app_private.free_times(least(greatest(p_limit, 1), 24)) f where app_private.switch_on('delivery_promise') and (app_private.current_user_active() or (select auth.uid()) is null) $$;

create function app_private.time_words(p_start timestamptz, p_end timestamptz) returns text language sql stable set search_path = '' as $$
  select to_char(p_start at time zone 'America/Chicago', 'Dy Mon FMDD, FMHH12:MI AM') || ' to ' || to_char(p_end at time zone 'America/Chicago', 'FMHH12:MI AM') $$;

-- Every way of booking (screen, file, schedule, merchant's system, customer) ends in this status change, so the rule stands here.
create function app_private.keep_promise() returns trigger language plpgsql security definer set search_path = '' as $$
declare f record;
begin
  if not app_private.switch_on('delivery_promise') then return new; end if;
  perform pg_advisory_xact_lock(hashtext('relaygrid:delivery_promise'));          -- two bookings cannot both take the last place
  if new.window_end is not null and app_private.promise_fits(coalesce(new.window_start, new.window_end - interval '2 hours'), new.window_end, new.id) then return new; end if;
  select * into f from app_private.free_times(1, new.id);
  perform app_private.require(f.starts_at is not null, 'no courier time is free in the next three days, so this delivery cannot be promised', '22023');
  perform app_private.require(new.window_end is null, 'that time is full. The next free time is ' || app_private.time_words(f.starts_at, f.ends_at), '22023');
  new.window_start := f.starts_at; new.window_end := f.ends_at;                    -- no time was asked for: the first free one is promised
  return new;
end; $$;
create trigger delivery_orders_keep_promise before update of status on public.delivery_orders for each row
  when (new.status = 'confirmed' and old.status in ('draft','quoted')) execute function app_private.keep_promise();

-- The time does not change the price, so moving it keeps the quote.
create function public.move_order_time(p_order uuid, p_start timestamptz, p_end timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
declare d public.delivery_orders;
begin
  select * into d from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and app_private.can_manage_order(p_order), 'order not found', 'P0002');
  perform app_private.require(d.status = 'quoted', 'only an order that is priced and not booked can be moved this way', '22023');
  perform app_private.require(p_end > now() and p_end - p_start between interval '30 minutes' and interval '12 hours', 'choose a time of 30 minutes to 12 hours that is not over', '22023');
  update public.delivery_orders set window_start = p_start, window_end = p_end, version = version + 1 where id = p_order;
  perform app_private.record_order_event(d, d.status, d.status, 'amended', 'user', 'moved to another delivery time', null,
    jsonb_build_object('fields', '["window_start","window_end"]'::jsonb, 'from', d.window_end, 'to', p_end));
end; $$;

create function public.set_promise(p_per_hour numeric, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb := app_private.setting('promise');
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_per_hour between 0.5 and 4, 'choose between 0.5 and 4 deliveries per courier hour', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  update app_private.settings set value = v_before || jsonb_build_object('per_hour', p_per_hour), updated_at = now() where key = 'promise';
  perform app_private.audit(app_private.platform_org_id(), 'promise.changed', 'setting', 'promise', v_before, jsonb_build_object('per_hour', p_per_hour, 'reason', trim(p_reason)));
end; $$;

-- ---------------------------------------------------------------- B117: act before an order is late
create table public.late_risks (
  order_id uuid primary key references public.delivery_orders(id),
  expected_at timestamptz not null, promised_at timestamptz not null,
  reason text not null check (reason in ('no_courier','not_started','running_behind')),
  seen_at timestamptz not null default now(), cleared_at timestamptz);

/* A route that earns less than the minimum margin is normally held back to gain company. With this switch on, a route with an
   order that is late, has under `risk_minutes` to spare, or was on the late list in the last hour may go out as long as it does not
   lose money. Courier pay is the same. */
create function app_private.min_margin(p_route uuid, p_standard int) returns int
language sql stable security definer set search_path = '' as $$
  select case when app_private.switch_on('late_control') and exists (
      select 1 from public.route_stops s join public.delivery_orders d on d.id = s.order_id
       where s.route_id = p_route and s.kind = 'dropoff' and d.status <> 'cancelled'
         and (greatest(s.planned_eta, now()) > d.window_end - make_interval(mins => (app_private.setting('promise')->>'risk_minutes')::int)
           or exists (select 1 from public.late_risks l where l.order_id = d.id and coalesce(l.cleared_at, now()) > now() - interval '1 hour'))) then 0 else p_standard end $$;
select pg_temp.patch('app_private.offer_economics(uuid,uuid,int)', '(r.revenue_cents * (comp->>''min_platform_contribution_bps'')::int / 10000));',
  '(r.revenue_cents * (comp->>''min_platform_contribution_bps'')::int / 10000));
  v_min_contrib := app_private.min_margin(p_route, v_min_contrib);');
select pg_temp.patch('public.revalidate_route_economics(uuid,int)', '(v_rev * (comp->>''min_platform_contribution_bps'')::int / 10000));',
  '(v_rev * (comp->>''min_platform_contribution_bps'')::int / 10000));
  v_min := app_private.min_margin(p_route, v_min);');

alter table public.late_risks enable row level security;
revoke all on public.late_risks from anon, authenticated;
grant select on public.late_risks to authenticated, service_role;
create policy late_risks_read on public.late_risks for select to authenticated using (app_private.can_manage_order(order_id));

-- When each open delivery is now expected. A courier behind at the next stop is assumed to stay that far behind.
create function app_private.expected_arrivals() returns table (order_id uuid, expected_at timestamptz, promised_at timestamptz, reason text)
language sql stable security definer set search_path = '' as $$
  with slip as (
    select r.id, r.status, greatest(interval '0', now() - min(s.planned_eta)) behind
      from public.routes r join public.route_stops s on s.route_id = r.id join public.delivery_orders d on d.id = s.order_id
     where r.status in ('planned','offered','assigned','in_progress')
       and case s.kind when 'pickup' then d.status in ('ready_for_pickup','planned','offered','assigned','arrived_pickup') else d.status in ('planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff') end
     group by r.id)
  select d.id, case when x.id is null then greatest(now() + make_interval(mins => p.risk + 20 + p.drive), d.window_start)   -- no courier: what is left of the safety time, 20 minutes to reach and load, the drive
            else greatest(s.planned_eta + x.behind, now()) end, d.window_end,
         case when x.id is null or x.status in ('planned','offered') then 'no_courier' when x.status = 'assigned' then 'not_started' else 'running_behind' end
    from public.delivery_orders d cross join lateral (select (app_private.setting('promise')->>'risk_minutes')::int risk,
           ceil(coalesce(app_private.road_miles(d.pickup_lat, d.pickup_lng, d.dropoff_lat, d.dropoff_lng), 8) / ((public.active_policy('merchant_pricing')).params->>'avg_speed_mph')::numeric * 60)::int drive) p
         left join slip x on x.id = d.route_id left join public.route_stops s on s.route_id = d.route_id and s.order_id = d.id and s.kind = 'dropoff'
   where d.window_end is not null and d.status in ('ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff') $$;

create function public.late_risk_sweep() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare x record; v_new int := 0; v_cleared int; v_told boolean;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('late_control') then return '{"new": 0, "cleared": 0}'; end if;
  for x in select a.*, d.organization_id, d.territory_id, d.requested_by, d.customer_user_id from app_private.expected_arrivals() a join public.delivery_orders d on d.id = a.order_id
            where a.expected_at > a.promised_at loop
    v_told := exists (select 1 from public.late_risks where order_id = x.order_id and cleared_at is null);
    insert into public.late_risks (order_id, expected_at, promised_at, reason) values (x.order_id, x.expected_at, x.promised_at, x.reason)
    on conflict (order_id) do update set expected_at = excluded.expected_at, promised_at = excluded.promised_at, reason = excluded.reason,
      seen_at = case when public.late_risks.cleared_at is null then public.late_risks.seen_at else now() end, cleared_at = null;
    if x.reason = 'no_courier' and not exists (select 1 from public.replan_requests r where r.territory_id = x.territory_id and (r.status in ('pending','processing') or r.last_reason_at > now() - interval '10 minutes')) then
      perform app_private.request_replan(x.territory_id, 'late_risk');
    end if;
    continue when v_told;
    v_new := v_new + 1;
    perform public.capture_notification(jsonb_build_object('organization_id', x.organization_id, 'recipient_user_id', coalesce(x.customer_user_id, x.requested_by), 'category', 'transactional', 'channel', 'in_app',
      'template', 'order.late_risk', 'subject', format('Order %s may be late', left(x.order_id::text, 8)), 'order_id', x.order_id, 'dedupe_key', format('late_risk:%s:%s', x.order_id, extract(epoch from x.promised_at)),
      'body', format('Promised by %s, now expected around %s. Operations has been told.', to_char(x.promised_at at time zone 'America/Chicago', 'FMHH12:MI AM'), to_char(x.expected_at at time zone 'America/Chicago', 'FMHH12:MI AM'))));
    if x.reason = 'running_behind' then perform public.queue_recipient_updates(x.order_id, 'running_late', extract(epoch from x.promised_at)::text); end if;
  end loop;
  update public.late_risks l set cleared_at = now() where cleared_at is null
     and not exists (select 1 from app_private.expected_arrivals() a where a.order_id = l.order_id and a.expected_at > a.promised_at);
  get diagnostics v_cleared = row_count;
  return jsonb_build_object('new', v_new, 'cleared', v_cleared);
end; $$;

select pg_temp.patch('public.queue_recipient_updates(uuid,text,text)', $q$('confirmed','picked_up','delivered','failed')$q$, $q$('confirmed','picked_up','running_late','delivered','failed')$q$);
select pg_temp.patch('public.claim_outbound(int)', $q$'window_end', d.window_end, 'alert', a.summary)$q$,
  $q$'window_end', case when m.template = 'running_late' then (select l.expected_at from public.late_risks l where l.order_id = d.id) else d.window_end end,
      'alert', case when m.kind = 'report' then (select w.summary from public.weekly_reports w where w.week_start = split_part(m.dedupe_key, ':', 2)::date) else a.summary end)$q$);
select pg_temp.patch('public.claim_outbound(int)', $q$when not app_private.switch_on('alert_messages') then 'alert messages are switched off'$q$,
  $q$when not app_private.switch_on(case m.kind when 'report' then 'weekly_report' else 'alert_messages' end) then case m.kind when 'report' then 'the weekly report is switched off' else 'alert messages are switched off' end$q$);
select pg_temp.patch('public.get_tracking(text)', $q$'dropoff_area', d.dropoff_postal_code,$q$, $q$'dropoff_area', d.dropoff_postal_code,
    'late_eta', (select l.expected_at from public.late_risks l where l.order_id = d.id and l.cleared_at is null and l.reason = 'running_behind'),$q$);

-- ---------------------------------------------------------------- B123: hours that need couriers
create table public.courier_shifts (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null, ends_at timestamptz not null check (ends_at - starts_at between interval '1 hour' and interval '12 hours'),
  places int not null check (places between 1 and 50), status text not null default 'open' check (status in ('open','closed')),
  created_by uuid references auth.users(id), created_at timestamptz not null default now(), unique (starts_at, ends_at));
create index courier_shifts_created_by_fk_idx on public.courier_shifts (created_by);
create table public.shift_claims (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.courier_shifts(id), courier_user_id uuid not null references public.courier_profiles(user_id) on delete cascade,
  availability_id uuid references public.courier_availability(id) on delete set null,
  claimed_at timestamptz not null default now(), released_at timestamptz);
create unique index shift_claims_one_active on public.shift_claims (shift_id, courier_user_id) where released_at is null;
create index shift_claims_courier_fk_idx on public.shift_claims (courier_user_id);
create index shift_claims_availability_fk_idx on public.shift_claims (availability_id);
alter table public.courier_shifts enable row level security;
alter table public.shift_claims enable row level security;
revoke all on public.courier_shifts, public.shift_claims from anon, authenticated;
grant select on public.courier_shifts, public.shift_claims to authenticated, service_role;
create policy courier_shifts_read on public.courier_shifts for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']) or exists (select 1 from public.courier_profiles c where c.user_id = (select auth.uid()) and c.status = 'active'));
create policy shift_claims_read on public.shift_claims for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

/* What each two-hour block of a day needs. Work = what is booked plus what the schedules will add, or the usual number for that
   weekday if that is higher. Open places that nobody took yet are shown apart: they are not couriers. */
create function public.courier_need(p_day date) returns table (starts_at timestamptz, ends_at timestamptz, booked int, scheduled int, usual numeric, needed int, on_shift numeric, open_places int)
language plpgsql stable security definer set search_path = '' as $$
declare v_rate numeric := (app_private.setting('promise')->>'per_hour')::numeric;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  return query
  with b as (select (p_day + make_time(h, 0, 0)) at time zone 'America/Chicago' f, h from generate_series(8, 18, 2) h),
  w as (
    select b.f, b.h,
      (select count(*) from app_private.booked_windows() x where x.e > b.f and x.e <= b.f + interval '2 hours')::int booked,
      (select count(*) from public.recurring_schedules s where s.active and p_day >= s.starts_on and (s.ends_on is null or p_day <= s.ends_on) and extract(dow from p_day)::int = any(s.days_of_week)
          and not (s.paused_from is not null and p_day >= s.paused_from and (s.paused_until is null or p_day <= s.paused_until))
          and s.window_end_local > make_time(b.h, 0, 0) and s.window_end_local <= make_time(b.h + 2, 0, 0)
          and not exists (select 1 from public.recurring_generation_log g join public.delivery_orders d on d.id = g.order_id where g.schedule_id = s.id and g.on_date = p_day and d.status not in ('draft','quoted')))::int scheduled,
      (select round(count(*) / 4.0, 1) from public.delivery_orders d where d.status not in ('draft','quoted','cancelled') and d.window_end is not null
          and (d.window_end at time zone 'America/Chicago')::date in (p_day - 7, p_day - 14, p_day - 21, p_day - 28)
          and extract(hour from d.window_end at time zone 'America/Chicago' - interval '1 second')::int / 2 * 2 = b.h) usual
      from b)
  select w.f, w.f + interval '2 hours', w.booked, w.scheduled, w.usual, ceil(greatest(w.booked + w.scheduled, w.usual) / (v_rate * 2))::int, round(app_private.courier_hours(w.f, w.f + interval '2 hours') / 2, 1),
    coalesce((select sum(s.places - (select count(*) from public.shift_claims c where c.shift_id = s.id and c.released_at is null))::int
                from public.courier_shifts s where s.status = 'open' and s.starts_at <= w.f and s.ends_at >= w.f + interval '2 hours'), 0)
    from w where w.f + interval '2 hours' > now() order by w.f;
end; $$;

create function public.open_courier_shift(p_start timestamptz, p_end timestamptz, p_places int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  perform app_private.require(p_end > now() and p_end - p_start between interval '1 hour' and interval '12 hours' and p_places between 1 and 50, 'choose 1 to 12 hours that are not over, and 1 to 50 places', '22023');
  insert into public.courier_shifts (starts_at, ends_at, places, created_by) values (p_start, p_end, p_places, (select auth.uid()))
  on conflict (starts_at, ends_at) do update set status = 'open', places = least(50, excluded.places +      -- adds places; a closed shift opens again with the new ones only
    case when courier_shifts.status = 'open' then courier_shifts.places else (select count(*) from public.shift_claims c where c.shift_id = courier_shifts.id and c.released_at is null) end) returning id into v_id;
  perform app_private.audit(app_private.platform_org_id(), 'courier_shift.opened', 'courier_shift', v_id::text, null, jsonb_build_object('from', p_start, 'to', p_end, 'places', p_places));
  return v_id;
end; $$;

-- One click for a day: a place for every courier that is missing and not already offered.
create function public.open_needed_shifts(p_day date) returns int
language plpgsql security definer set search_path = '' as $$
declare n record; v_gap int; v_total int := 0;
begin
  for n in select * from public.courier_need(p_day) loop                       -- checks the role
    v_gap := ceil(n.needed - n.on_shift)::int - n.open_places;
    continue when v_gap <= 0;
    perform public.open_courier_shift(n.starts_at, n.ends_at, least(50, v_gap));
    v_total := v_total + v_gap;
  end loop;
  return v_total;
end; $$;

-- The shifts of a day with who took them; names are not readable from the tables.
create function public.day_shifts(p_day date) returns table (id uuid, starts_at timestamptz, ends_at timestamptz, places int, status text, who text[])
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  return query select s.id, s.starts_at, s.ends_at, s.places, s.status, coalesce((select array_agg(coalesce(nullif(p.display_name, ''), 'courier') order by c.claimed_at)
      from public.shift_claims c left join public.profiles p on p.id = c.courier_user_id where c.shift_id = s.id and c.released_at is null), '{}')
    from public.courier_shifts s where (s.starts_at at time zone 'America/Chicago')::date = p_day and s.ends_at > now() order by s.starts_at;
end; $$;

create function public.close_courier_shift(p_shift uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  update public.courier_shifts set status = 'closed' where id = p_shift and status = 'open';   -- couriers who took it keep their hours
  perform app_private.require(found, 'shift not found', 'P0002');
  perform app_private.audit(app_private.platform_org_id(), 'courier_shift.closed', 'courier_shift', p_shift::text);
end; $$;

-- Taking a shift publishes those hours. It promises no pay: a courier is paid for the routes they accept.
create function public.claim_shift(p_shift uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.courier_shifts; v_uid uuid := (select auth.uid()); v_why text[]; v_slot uuid;
begin
  perform app_private.require(exists (select 1 from public.courier_profiles where user_id = v_uid), 'courier profile required');
  select * into s from public.courier_shifts where id = p_shift for update;
  perform app_private.require(found and s.status = 'open' and s.ends_at > now(), 'this shift is no longer open', '22023');
  v_why := app_private.courier_ineligibility(v_uid, greatest(s.starts_at, now()));
  v_why := array(select w from unnest(v_why) w where w !~* 'availab');           -- these hours are what the shift adds
  perform app_private.require(cardinality(v_why) = 0, 'you cannot take shifts yet: ' || array_to_string(v_why, '; '), '22023');
  perform app_private.require(not exists (select 1 from public.shift_claims where shift_id = p_shift and courier_user_id = v_uid and released_at is null), 'you already have this shift', '22023');
  perform app_private.require((select count(*) from public.shift_claims where shift_id = p_shift and released_at is null) < s.places, 'this shift is full', '22023');
  begin
    insert into public.courier_availability (courier_user_id, during) values (v_uid, tstzrange(s.starts_at, s.ends_at)) returning id into v_slot;
  exception when exclusion_violation then
    raise exception 'you already published time in these hours' using errcode = '23P01';
  end;
  insert into public.shift_claims (shift_id, courier_user_id, availability_id) values (p_shift, v_uid, v_slot);
  perform app_private.audit(null, 'courier_shift.claimed', 'courier_shift', p_shift::text);
end; $$;

create function public.release_shift(p_shift uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.shift_claims; s public.courier_shifts;
begin
  select * into s from public.courier_shifts where id = p_shift for update;
  select * into c from public.shift_claims where shift_id = p_shift and courier_user_id = (select auth.uid()) and released_at is null for update;
  perform app_private.require(c.id is not null, 'you do not have this shift', 'P0002');
  perform app_private.require(s.starts_at > now(), 'this shift has started: tell dispatch instead', '22023');
  update public.shift_claims set released_at = now() where id = c.id;
  delete from public.courier_availability where id = c.availability_id;
  perform app_private.audit(null, 'courier_shift.released', 'courier_shift', p_shift::text);
end; $$;
-- How many places are free, without showing a courier who the others are.
create function public.shift_places_left(p_shift uuid) returns int language sql stable security definer set search_path = '' as $$
  select s.places - (select count(*) from public.shift_claims c where c.shift_id = s.id and c.released_at is null)::int from public.courier_shifts s where s.id = p_shift $$;
-- Clearing the hours gives the place back too.
create function app_private.free_shift_place() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.shift_claims set released_at = now() where availability_id = old.id and released_at is null;
  return old;
end; $$;
create trigger courier_availability_free_shift before delete on public.courier_availability for each row execute function app_private.free_shift_place();

-- ---------------------------------------------------------------- B118: a payout is looked up before it is sent again
alter table public.payout_instructions add column provider_asked_at timestamptz;
drop function public.due_test_payouts(int);
/* `asked_before`: an earlier request for this payout may have arrived although no answer did. The provider forgets a repeat key
   after about a day, so the caller looks the transfer up first. The note is committed before the request is made. */
create function public.due_test_payouts(p_limit int default 10) returns table (id uuid, amount_cents int, account_ref text, attempt int, asked_before boolean)
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  return query
  with due as (
    select p.id, p.provider_asked_at asked, a.account_ref from public.payout_instructions p join public.courier_payout_accounts a on a.courier_user_id = p.courier_user_id and a.ready
     where p.status = 'APPROVED' and app_private.switch_on('payouts_test') order by p.approved_at limit least(p_limit, 50) for update of p skip locked)
  update public.payout_instructions p set provider_asked_at = now() from due where p.id = due.id
  returning p.id, p.amount_cents, due.account_ref, (select count(*)::int from public.payout_state_events e where e.payout_id = p.id and e.to_state = 'SUBMITTED'), due.asked is not null;
end; $$;

-- the courier's account at the payment provider is personal data: shown in the export, deleted there and here on erasure
select pg_temp.patch('public.my_data_export()', $q$'privacy_requests', coalesce($q$, $q$'payout_account', (select jsonb_build_object('provider', a.provider, 'reference', a.account_ref, 'ready', a.ready, 'created_at', a.created_at)
                  from public.courier_payout_accounts a where a.courier_user_id = v_uid),
    'privacy_requests', coalesce($q$);
alter table public.erasure_tasks drop constraint erasure_tasks_kind_check, add constraint erasure_tasks_kind_check check (kind in ('auth_account','evidence_object','payout_account'));
select pg_temp.patch('app_private.plan_erasure_tasks()', $q$values (new.id, new.user_id, 'auth_account', new.user_id::text);$q$, $q$values (new.id, new.user_id, 'auth_account', new.user_id::text);
  insert into public.erasure_tasks (privacy_request_id, user_id, kind, target_id) select new.id, new.user_id, 'payout_account', account_ref from public.courier_payout_accounts where courier_user_id = new.user_id;$q$);
select pg_temp.patch('public.complete_erasure_task(bigint,text)', $q$kind = 'auth_account'$q$, $q$kind in ('auth_account','payout_account')$q$);
select pg_temp.patch('public.complete_erasure_task(bigint,text)', $q$perform app_private.audit(null, 'privacy.identity_erased'$q$, $q$if t.kind = 'payout_account' then delete from public.courier_payout_accounts where account_ref = t.target_id; end if;
  perform app_private.audit(null, case t.kind when 'auth_account' then 'privacy.identity_erased' else 'privacy.payout_account_erased' end$q$);

-- ---------------------------------------------------------------- B119: our records against the payment provider's own list (test mode)
create function public.test_recon_due(p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := coalesce(app_private.setting('provider_recon_schedule'), '{}'); v_local timestamp := p_now at time zone 'America/Chicago'; v_key text := 'stripe_test:' || v_local::date; j public.scheduled_job_runs;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not coalesce((c->>'enabled')::boolean, false) or not (app_private.switch_on('card_payments_test') or app_private.switch_on('payouts_test')) or v_local::time < coalesce(c->>'local_time', '06:00')::time then return '{"due": false}'; end if;
  select * into j from public.scheduled_job_runs where job = 'provider_reconciliation' and run_key = v_key;
  if found and (j.status in ('succeeded','dead') or j.next_attempt_at > p_now) then return '{"due": false}'; end if;
  return jsonb_build_object('due', true, 'run_key', v_key, 'from', p_now - make_interval(hours => coalesce((c->>'lookback_hours')::int, 48)), 'to', p_now);
end; $$;

/* `p_items`: every charge and transfer the provider lists for the period. Both directions are compared: what they have and we do
   not, and what we marked as paid and they do not have. Nothing is corrected here; each difference becomes a finding for finance. */
create function public.reconcile_test_provider(p_from timestamptz, p_to timestamptz, p_items jsonb, p_source text, p_run_key text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_run uuid; t jsonb; ip public.invoice_payments; po public.payout_instructions; v_kind text; v_what text; v_target uuid; v_ours jsonb; v_late boolean; v_matched int := 0; v_flight int := 0; v_found int;
        v_wait interval := make_interval(mins => coalesce((app_private.setting('provider_recon_delay_minutes'))::int, 60));
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  perform app_private.require(p_source in ('scheduled','manual') and p_from < p_to and jsonb_typeof(p_items) = 'array', 'invalid period or list', '22023');
  perform pg_advisory_xact_lock(hashtext('relaygrid:provider_recon:stripe_test'));
  insert into public.provider_reconciliation_runs (provider, window_from, window_to, delayed_after_minutes, source, run_key)
  values ('stripe_test', p_from, p_to, extract(epoch from v_wait) / 60, p_source, p_run_key) returning id into v_run;
  for t in select x from jsonb_array_elements(p_items) x order by x->>'created_at', x->>'id' loop
    v_kind := null; v_target := null; v_ours := null; v_late := (t->>'created_at')::timestamptz < now() - v_wait;
    if t->>'type' = 'charge' then
      v_what := 'invoice';
      select * into ip from public.invoice_payments where payment_ref = t->>'payment_ref' or id::text = t->>'target' order by (payment_ref = t->>'payment_ref') desc nulls last limit 1;
      v_target := ip.id; v_ours := jsonb_build_object('status', ip.status, 'amount_cents', ip.amount_cents, 'refunded_cents', ip.refunded_cents);
      if ip.id is null then v_kind := 'missing';
      elsif ip.status = 'paid' and ip.payment_ref is distinct from t->>'payment_ref' then v_kind := 'duplicate';
      elsif ip.amount_cents <> (t->>'amount_cents')::int then v_kind := 'mismatched';
      elsif ip.status <> 'paid' or ip.refunded_cents <> coalesce((t->>'refunded_cents')::int, 0) then v_kind := 'missing'; end if;
    else
      v_what := 'payout';
      select * into po from public.payout_instructions where provider_ref = t->>'id' or id::text = t->>'target' order by (provider_ref = t->>'id') desc nulls last limit 1;
      v_target := po.id; v_ours := jsonb_build_object('status', po.status, 'amount_cents', po.amount_cents);
      if po.id is null then v_kind := 'missing';
      elsif po.provider_ref is not null and po.provider_ref <> t->>'id' then v_kind := 'duplicate';
      elsif po.amount_cents <> (t->>'amount_cents')::int or coalesce((t->>'reversed_cents')::int, 0) > 0 then v_kind := 'mismatched';
      elsif po.status not in ('PAID','RECONCILED') then v_kind := 'missing'; end if;
    end if;
    if v_kind is null then v_matched := v_matched + 1; continue; end if;
    if v_kind = 'missing' and not v_late then v_flight := v_flight + 1; continue; end if;      -- its event may still be on the way
    insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
    values (v_run, v_kind, t->>'id' || case when coalesce((t->>'refunded_cents')::int, 0) > 0 then ':refund:' || (t->>'refunded_cents') else '' end, v_what, v_target, t, v_ours) on conflict (kind, provider_txn_id) do nothing;
  end loop;
  insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
  select v_run, 'mismatched', x.ref, x.what, x.id, '{"listed_by_provider": false}', jsonb_build_object('status', 'paid', 'amount_cents', x.amount)
    from (select coalesce(payment_ref, id::text) ref, 'invoice' what, id, amount_cents amount, paid_at at from public.invoice_payments where status = 'paid'
          union all select coalesce(p.provider_ref, p.id::text), 'payout', p.id, p.amount_cents, e.at from public.payout_instructions p join public.payout_state_events e on e.payout_id = p.id and e.to_state = 'PAID'
                     where p.provider = 'stripe_test' and p.status in ('PAID','RECONCILED')) x
   where x.at > p_from + v_wait and x.at < p_to - v_wait and not exists (select 1 from jsonb_array_elements(p_items) i where x.ref in (i->>'id', i->>'payment_ref'))
  on conflict (kind, provider_txn_id) do nothing;
  select count(*) into v_found from public.provider_reconciliation_findings where run_id = v_run;
  update public.provider_reconciliation_runs set pulled = jsonb_array_length(p_items), matched = v_matched, in_flight = v_flight, findings = v_found where id = v_run;
  if p_run_key is not null then
    insert into public.scheduled_job_runs (job, run_key, status, attempts, detail) values ('provider_reconciliation', p_run_key, 'succeeded', 1, jsonb_build_object('run', v_run, 'findings', v_found))
    on conflict (job, run_key) do update set status = 'succeeded', attempts = scheduled_job_runs.attempts + 1, last_error = null, next_attempt_at = null, detail = excluded.detail, updated_at = now();
  end if;
  if v_found > 0 then perform app_private.emit('finance.provider_recon_findings', app_private.platform_org_id(), v_run::text, jsonb_build_object('findings', v_found)); end if;
  perform app_private.audit(app_private.platform_org_id(), 'finance.provider_reconciled', 'provider_reconciliation_run', v_run::text, null, jsonb_build_object('provider', 'stripe_test', 'pulled', jsonb_array_length(p_items), 'findings', v_found, 'source', p_source));
  return jsonb_build_object('run', v_run, 'pulled', jsonb_array_length(p_items), 'matched', v_matched, 'in_flight', v_flight, 'findings', v_found);
end; $$;

-- The event that should have arrived, rebuilt from the provider's list. Finance decides; the usual receiver applies it, so every check still runs.
create function public.provider_finding_event(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare f public.provider_reconciliation_findings; v_refund int;
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  select x.* into f from public.provider_reconciliation_findings x join public.provider_reconciliation_runs r on r.id = x.run_id and r.provider = 'stripe_test' where x.id = p_id and x.status = 'open';
  perform app_private.require(found and f.kind = 'missing' and f.target_id is not null, 'this difference cannot be recorded from here: correct it at the provider or in Finance', '22023');
  if f.target_kind = 'payout' then
    return jsonb_build_object('provider', 'stripe_test', 'id', 'list:' || f.provider_txn_id, 'type', 'reconciliation', 'kind', 'payout_paid', 'target', f.target_id, 'ref', f.expected->>'id', 'amount_cents', f.expected->'amount_cents', 'currency', 'usd');
  end if;
  v_refund := case when f.actual->>'status' = 'paid' then (f.expected->>'refunded_cents')::int else 0 end;
  return jsonb_build_object('provider', 'stripe_test', 'id', 'list:' || f.provider_txn_id || case when v_refund > 0 then '' else ':paid' end, 'type', 'reconciliation', 'kind', case when v_refund > 0 then 'invoice_refunded' else 'invoice_paid' end, 'target', f.target_id,
    'ref', (select session_ref from public.invoice_payments where id = f.target_id), 'payment_ref', f.expected->>'payment_ref', 'amount_cents', case when v_refund > 0 then to_jsonb(v_refund) else f.expected->'amount_cents' end, 'currency', 'usd');
end; $$;

-- ---------------------------------------------------------------- B120: updates for repeating orders, and STOP by text
alter table public.recurring_schedules add column updates_email text check (length(updates_email) <= 254), add column updates_sms boolean not null default false, add column updates_by uuid references auth.users(id);
create index recurring_schedules_updates_by_fk_idx on public.recurring_schedules (updates_by);
create function public.set_recurring_contact(p_schedule uuid, p_email text, p_sms boolean, p_agreed boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules; v_email text := nullif(lower(trim(coalesce(p_email, ''))), ''); v_phone text;
begin
  select * into s from public.recurring_schedules where id = p_schedule for update;
  perform app_private.require(found and (app_private.has_org_role(s.organization_id, array['owner','admin','dispatcher']) or app_private.is_platform_role(array['owner','admin','dispatcher'])), 'schedule not found', 'P0002');
  v_phone := app_private.e164(s.template->>'recipient_phone');
  if v_email is not null or coalesce(p_sms, false) then
    perform app_private.require(coalesce(p_agreed, false), 'confirm that the recipient agreed to get updates', '22023');
    perform app_private.require(v_email is null or v_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'enter a valid email address', '22023');
    perform app_private.require(not coalesce(p_sms, false) or v_phone is not null, 'the recipient phone number cannot receive texts', '22023');
    perform app_private.require(not exists (select 1 from app_private.contact_suppressions x where x.contact_hash in (app_private.contact_hash(v_email), case when p_sms then app_private.contact_hash(v_phone) end)), 'this recipient asked not to get updates', '22023');
  end if;
  update public.recurring_schedules set updates_email = v_email, updates_sms = coalesce(p_sms, false), updates_by = (select auth.uid()) where id = p_schedule;
  perform app_private.audit(s.organization_id, 'recipient_updates.schedule', 'recurring_schedule', p_schedule::text, null, jsonb_build_object('email', v_email is not null, 'sms', coalesce(p_sms, false)));
end; $$;
create function app_private.recurring_contact() returns trigger language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules; v_email text; v_sms boolean;
begin
  if tg_table_name = 'recurring_schedules' then                                   -- agreement to texts was for the old number
    new.updates_sms := false; return new;
  end if;
  select * into s from public.recurring_schedules where id = new.recurring_schedule_id;
  select case when not exists (select 1 from app_private.contact_suppressions x where x.contact_hash = app_private.contact_hash(s.updates_email)) then s.updates_email end,
         s.updates_sms and app_private.e164(new.recipient_phone) is not null and not exists (select 1 from app_private.contact_suppressions x where x.contact_hash = app_private.contact_hash(app_private.e164(new.recipient_phone)))
    into v_email, v_sms;
  if v_email is not null or v_sms then insert into public.recipient_contacts (order_id, email, sms, recorded_by) values (new.id, v_email, v_sms, s.updates_by) on conflict do nothing; end if;
  return null;
end; $$;
create trigger delivery_orders_recurring_contact after insert on public.delivery_orders for each row when (new.recurring_schedule_id is not null) execute function app_private.recurring_contact();
create trigger recurring_schedules_text_consent before update of template on public.recurring_schedules for each row
  when (app_private.e164(old.template->>'recipient_phone') is distinct from app_private.e164(new.template->>'recipient_phone')) execute function app_private.recurring_contact();

-- A reply to a text. STOP covers every merchant, as the link does; START only undoes a stop made by that number.
create function public.receive_text_reply(p_from text, p_text text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_phone text := app_private.e164(p_from); v_word text := upper(regexp_replace(coalesce(p_text, ''), '[^A-Za-z]', '', 'g'));
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if v_phone is null then return 'ignored'; end if;
  if v_word in ('STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT','REVOKE','OPTOUT') then
    insert into app_private.contact_suppressions (contact_hash) values (app_private.contact_hash(v_phone)) on conflict do nothing;
    update public.outbound_messages m set status = 'cancelled', error = 'the recipient replied STOP' from public.delivery_orders d
     where d.id = m.order_id and m.channel = 'sms' and m.status = 'queued' and app_private.e164(d.recipient_phone) = v_phone;
    perform app_private.audit(null, 'recipient_updates.stopped_by_text', 'contact', left(encode(app_private.contact_hash(v_phone), 'hex'), 12));
    return 'stopped';
  elsif v_word in ('START','UNSTOP') then
    delete from app_private.contact_suppressions where contact_hash = app_private.contact_hash(v_phone);
    perform app_private.audit(null, 'recipient_updates.started_by_text', 'contact', left(encode(app_private.contact_hash(v_phone), 'hex'), 12));
    return 'started';
  end if;
  return 'ignored';
end; $$;
-- The text provider accepts a message first and says later whether it arrived.
create function public.receive_text_status(p_ref text, p_status text, p_code text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if p_status not in ('undelivered','failed') then return false; end if;
  update public.outbound_messages set status = 'failed', error = left('the phone network did not deliver it' || coalesce(' (' || p_code || ')', ''), 300) where provider = 'twilio' and provider_ref = p_ref and status = 'sent';
  return found;
end; $$;
create index outbound_messages_provider_ref_idx on public.outbound_messages (provider_ref) where provider_ref is not null;

-- ---------------------------------------------------------------- B121: a merchant's own system sends orders
-- A key acts as the person who made it, for one merchant. It ends with that person's access; only its hash is kept.
create table app_private.api_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id), name text not null check (length(trim(name)) between 2 and 60),
  key_hash bytea not null unique, hint text not null, created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(), last_used_at timestamptz, revoked_at timestamptz);
create index api_keys_organization_id_fk_idx on app_private.api_keys (organization_id);
create index api_keys_created_by_fk_idx on app_private.api_keys (created_by);
alter table app_private.api_keys enable row level security;

create function public.create_api_key(p_org uuid, p_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_key text := 'rgk_' || encode(extensions.gen_random_bytes(24), 'hex'); v_id uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']) and exists (select 1 from public.organizations where id = p_org and kind in ('merchant','enterprise')), 'owner or admin of the merchant only');
  perform app_private.require(app_private.switch_on('merchant_api'), 'connections are not available yet', '55000');
  perform app_private.require(length(trim(coalesce(p_name, ''))) between 2 and 60, 'give the key a name of 2 to 60 characters', '22023');
  perform pg_advisory_xact_lock(hashtext('relaygrid:api_keys:' || p_org));
  perform app_private.require((select count(*) from app_private.api_keys where organization_id = p_org and revoked_at is null) < 5, 'five keys are in use: turn one off first', '22023');
  insert into app_private.api_keys (organization_id, name, key_hash, hint, created_by) values (p_org, trim(p_name), extensions.digest(v_key, 'sha256'), right(v_key, 4), (select auth.uid())) returning id into v_id;
  perform app_private.audit(p_org, 'api_key.created', 'api_key', v_id::text, null, jsonb_build_object('name', trim(p_name)));
  return v_key;
end; $$;
create function public.list_api_keys(p_org uuid) returns table (id uuid, name text, hint text, created_at timestamptz, last_used_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select k.id, k.name, k.hint, k.created_at, k.last_used_at from app_private.api_keys k where k.organization_id = p_org and k.revoked_at is null and app_private.has_org_role(p_org, array['owner','admin']) order by k.created_at $$;
create function public.revoke_api_key(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  update app_private.api_keys k set revoked_at = now() where k.id = p_id and k.revoked_at is null and (app_private.has_org_role(k.organization_id, array['owner','admin']) or app_private.is_platform_role(array['owner','admin'])) returning organization_id into v_org;
  perform app_private.require(v_org is not null, 'key not found', 'P0002');
  perform app_private.audit(v_org, 'api_key.revoked', 'api_key', p_id::text);
end; $$;
create function public.use_api_key(p_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare k app_private.api_keys;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('merchant_api') then return null; end if;
  select x.* into k from app_private.api_keys x join public.organizations o on o.id = x.organization_id and o.status = 'active'
    join public.organization_memberships m on m.organization_id = x.organization_id and m.user_id = x.created_by and m.status = 'active' and m.role in ('owner','admin')
    join public.profiles p on p.id = x.created_by and p.account_status = 'active'
   where x.key_hash = decode(p_hash, 'hex') and x.revoked_at is null;
  if not found then return null; end if;
  update app_private.api_keys set last_used_at = now() where id = k.id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return jsonb_build_object('id', k.id, 'organization', k.organization_id, 'user', k.created_by);
end; $$;
insert into app_private.rate_limit_policies (scope, max_hits, window_seconds, note) values ('api_key', 120, 60, 'B121: requests with one merchant key'), ('api_denied_ip', 30, 300, 'B121: requests with no valid key, per address') on conflict do nothing;

-- ---------------------------------------------------------------- B122: signed delivery updates to the merchant's system
create table public.merchant_webhooks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id), url text not null check (length(url) <= 500 and url ~ '^https?://[^\s@]+$'),
  status text not null default 'active' check (status in ('active','paused','removed')), paused_reason text,
  secret_version int not null default 1, secret_changed_at timestamptz not null default now(),
  created_by uuid references auth.users(id), created_at timestamptz not null default now());
create unique index merchant_webhooks_one on public.merchant_webhooks (organization_id) where status <> 'removed';
create index merchant_webhooks_organization_id_fk_idx on public.merchant_webhooks (organization_id);
create index merchant_webhooks_created_by_fk_idx on public.merchant_webhooks (created_by);
create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  webhook_id uuid not null references public.merchant_webhooks(id), order_id uuid references public.delivery_orders(id), order_event_id bigint,
  event text not null check (event in ('ping','order.status_changed')), order_status text,
  status text not null default 'queued' check (status in ('queued','sending','delivered','failed','cancelled')),
  attempts int not null default 0, next_attempt_at timestamptz not null default now(), claimed_at timestamptz,
  response_code int, error text check (length(error) <= 200), created_at timestamptz not null default now(), delivered_at timestamptz,
  unique (webhook_id, order_event_id), check ((event = 'ping') = (order_id is null)));
create index webhook_deliveries_due_idx on public.webhook_deliveries (next_attempt_at) where status in ('queued','sending');
create index webhook_deliveries_order_id_fk_idx on public.webhook_deliveries (order_id);
alter table public.merchant_webhooks enable row level security;
alter table public.webhook_deliveries enable row level security;
revoke all on public.merchant_webhooks, public.webhook_deliveries from anon, authenticated;
grant select on public.merchant_webhooks, public.webhook_deliveries to authenticated, service_role;
create policy merchant_webhooks_read on public.merchant_webhooks for select to authenticated using (app_private.has_org_role(organization_id, array['owner','admin']) or app_private.is_platform_role(array['owner','admin']));
create policy webhook_deliveries_read on public.webhook_deliveries for select to authenticated using (exists (select 1 from public.merchant_webhooks w where w.id = webhook_id));

create function public.set_merchant_webhook(p_org uuid, p_url text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_url text := nullif(trim(coalesce(p_url, '')), '');
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']) and exists (select 1 from public.organizations where id = p_org and kind in ('merchant','enterprise')), 'owner or admin of the merchant only');
  perform app_private.require(v_url is null or app_private.switch_on('merchant_webhooks'), 'delivery updates to your system are not available yet', '55000');
  update public.merchant_webhooks set status = 'removed' where organization_id = p_org and status <> 'removed' and url is distinct from v_url returning id into v_id;
  update public.webhook_deliveries set status = 'cancelled' where webhook_id = v_id and status = 'queued';
  if v_url is null then
    perform app_private.audit(p_org, 'merchant_webhook.removed', 'merchant_webhook', v_id::text);
    return null;
  end if;
  insert into public.merchant_webhooks (organization_id, url, created_by) values (p_org, v_url, (select auth.uid()))
  on conflict (organization_id) where status <> 'removed' do update set status = 'active', paused_reason = null returning id into v_id;
  insert into public.webhook_deliveries (webhook_id, event) values (v_id, 'ping');
  perform app_private.audit(p_org, 'merchant_webhook.set', 'merchant_webhook', v_id::text, null, jsonb_build_object('host', substring(v_url from '^https?://([^/:?#]+)')));
  return v_id;
end; $$;
create function public.rotate_webhook_secret(p_webhook uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare w public.merchant_webhooks;
begin
  update public.merchant_webhooks set secret_version = secret_version + 1, secret_changed_at = now() where id = p_webhook and status <> 'removed' and app_private.has_org_role(organization_id, array['owner','admin']) returning * into w;
  perform app_private.require(w.id is not null, 'connection not found', 'P0002');
  perform app_private.audit(w.organization_id, 'merchant_webhook.secret_changed', 'merchant_webhook', p_webhook::text);
  return w.secret_version;
end; $$;
-- After the merchant fixed their side: what failed in the last week is sent again, in order.
create function public.resume_merchant_webhook(p_webhook uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_n int;
begin
  update public.merchant_webhooks set status = 'active', paused_reason = null where id = p_webhook and status <> 'removed' and app_private.has_org_role(organization_id, array['owner','admin']) returning organization_id into v_org;
  perform app_private.require(v_org is not null, 'connection not found', 'P0002');
  update public.webhook_deliveries set status = 'queued', attempts = 0, next_attempt_at = now(), error = null where webhook_id = p_webhook and status = 'failed' and created_at > now() - interval '7 days';
  get diagnostics v_n = row_count;
  perform app_private.audit(v_org, 'merchant_webhook.resumed', 'merchant_webhook', p_webhook::text, null, jsonb_build_object('again', v_n));
  return v_n;
end; $$;
create function app_private.queue_webhook() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if app_private.switch_on('merchant_webhooks') then
    insert into public.webhook_deliveries (webhook_id, order_id, order_event_id, event, order_status)
    select w.id, new.order_id, new.id, 'order.status_changed', new.to_status from public.merchant_webhooks w where w.organization_id = new.organization_id and w.status <> 'removed' on conflict do nothing;
  end if;
  return null;
end; $$;
-- "draft" and "quoted" are not news; offers to couriers are internal
create trigger order_events_zz_webhook after insert on public.order_events for each row
  when (new.event = 'status_changed' and new.to_status not in ('draft','quoted','planned','offered')) execute function app_private.queue_webhook();

-- One update at a time per order, oldest first, so the merchant never reads "delivered" before "picked up".
create function public.claim_webhooks(p_limit int default 20) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('merchant_webhooks') then return '[]'; end if;
  update public.webhook_deliveries set status = 'queued' where status = 'sending' and claimed_at < now() - interval '5 minutes';
  with due as (
    select x.id from public.webhook_deliveries x join public.merchant_webhooks w on w.id = x.webhook_id and w.status = 'active'
     where x.status = 'queued' and x.next_attempt_at <= now()
       and not exists (select 1 from public.webhook_deliveries y where y.webhook_id = x.webhook_id and y.order_id = x.order_id and y.order_event_id < x.order_event_id and y.status in ('queued','sending'))
     order by x.created_at limit least(p_limit, 100) for update of x skip locked),
  got as (update public.webhook_deliveries x set status = 'sending', attempts = attempts + 1, claimed_at = now() from due where x.id = due.id returning x.*)
  select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'url', w.url, 'webhook', w.id, 'secret_version', w.secret_version, 'secret_changed_at', w.secret_changed_at, 'event', g.event, 'created_at', g.created_at,
      'data', case when g.order_id is not null then jsonb_build_object('order', g.order_id, 'reference', d.merchant_reference, 'status', g.order_status, 'sequence', g.order_event_id, 'at', g.created_at, 'window_start', d.window_start, 'window_end', d.window_end) end)), '[]') into v
    from got g join public.merchant_webhooks w on w.id = g.webhook_id left join public.delivery_orders d on d.id = g.order_id;
  return v;
end; $$;
-- Eight tries over about a day. Then the connection is paused and the merchant is told, so later updates wait instead of failing one by one.
create function public.finish_webhook(p_id uuid, p_ok boolean, p_code int, p_error text) returns text
language plpgsql security definer set search_path = '' as $$
declare x public.webhook_deliveries; w public.merchant_webhooks;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.webhook_deliveries set response_code = p_code, error = case when not p_ok then left(p_error, 200) end, delivered_at = case when p_ok then now() end,
         status = case when p_ok then 'delivered' when event = 'ping' or attempts >= 8 then 'failed' else 'queued' end, next_attempt_at = now() + make_interval(mins => (array[1, 5, 15, 60, 180, 360, 720, 720])[least(attempts, 8)])
   where id = p_id and status = 'sending' returning * into x;
  if x.status = 'failed' and x.event <> 'ping' then
    update public.merchant_webhooks set status = 'paused', paused_reason = left('your system did not accept an update for a day: ' || coalesce(p_error, ''), 200) where id = x.webhook_id and status = 'active' returning * into w;
    if w.id is not null then
      perform public.capture_notification(jsonb_build_object('organization_id', w.organization_id, 'recipient_user_id', w.created_by, 'category', 'transactional', 'channel', 'in_app', 'template', 'webhook.paused',
        'subject', 'Delivery updates to your system are paused', 'body', 'Your system did not accept them for a day. Fix it, then press "Send again" under Connect.', 'dedupe_key', format('webhook_paused:%s:%s', w.id, x.id)));
    end if;
  end if;
  return x.status;
end; $$;

-- ---------------------------------------------------------------- B124: the week in numbers, against the targets
create table public.weekly_reports (week_start date primary key check (extract(isodow from week_start) = 1), data jsonb not null, summary text not null, created_at timestamptz not null default now());
alter table public.weekly_reports enable row level security;
revoke all on public.weekly_reports from anon, authenticated;
grant select on public.weekly_reports to authenticated, service_role;
create policy weekly_reports_read on public.weekly_reports for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));
alter table public.outbound_messages drop constraint outbound_messages_kind_check, add constraint outbound_messages_kind_check check (kind in ('recipient_update','alert','test','report'));

create function app_private.week_numbers(p_week date) returns jsonb
language sql stable security definer set search_path = '' as $$
  with w as (select p_week::timestamp at time zone 'America/Chicago' f, (p_week + 7)::timestamp at time zone 'America/Chicago' t),
  done as (select e.order_id, min(e.created_at) at, d.window_end, d.organization_id from public.order_events e join public.delivery_orders d on d.id = e.order_id, w
            where e.to_status = 'delivered' and e.event = 'status_changed' and e.created_at >= w.f and e.created_at < w.t and d.return_of_order_id is null group by 1, 3, 4),
  r as (select r.id, r.revenue_cents, r.courier_pay_cents, r.variable_costs_cents, o.economics->'metrics' m from public.routes r join public.route_offers o on o.route_id = r.id and o.status = 'accepted' and o.courier_user_id = r.courier_user_id, w
         where r.status = 'completed' and r.updated_at >= w.f and r.updated_at < w.t)
  select jsonb_build_object(
    'delivered', (select count(*) from done), 'with_time', (select count(*) from done where window_end is not null),
    'on_time_pct', (select round(100.0 * count(*) filter (where at <= window_end) / nullif(count(*), 0), 1) from done where window_end is not null),
    'failed', (select count(distinct e.order_id) from public.order_events e, w where e.to_status = 'failed' and e.created_at >= w.f and e.created_at < w.t),
    'routes', (select count(*) from r),
    'deliveries_per_hour', (select round((select count(*) from public.route_stops s where s.kind = 'dropoff' and s.route_id in (select id from r)) * 60.0 / nullif(sum((m->>'est_minutes')::int), 0), 2) from r),
    'revenue_cents', (select coalesce(sum(revenue_cents), 0) from r), 'margin_cents', (select coalesce(sum(revenue_cents - courier_pay_cents - variable_costs_cents), 0) from r),
    'margin_pct', (select round(100.0 * sum(revenue_cents - courier_pay_cents - variable_costs_cents) / nullif(sum(revenue_cents), 0), 1) from r),
    'courier_net_hour_cents', (select round(sum(courier_pay_cents - (m->>'guaranteed_pay_cents')::int + (m->>'est_net_cents')::int) * 60.0 / nullif(sum((m->>'est_minutes')::int), 0)) from r),
    'merchants', (select count(distinct organization_id) from done),
    'top_merchant_pct', (select round(100.0 * max(n) / nullif(sum(n), 0), 1) from (select count(*) n from done group by organization_id) x)) $$;
create function app_private.open_risks() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('critical_alerts', (select count(*) from public.ops_alerts where severity = 'critical' and status <> 'resolved'),
    'overdue_problems', (select count(*) from public.exceptions where status in ('open','acknowledged') and due_at < now()),
    'late_now', (select count(*) from public.delivery_orders where window_end < now() and status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff')),
    'money_differences', (select count(*) from public.provider_reconciliation_findings where status = 'open'),
    'papers_expiring_30d', (select count(*) from public.courier_profiles where status = 'active' and eligibility_expires_on < current_date + 30),
    'go_live_items_open', (select count(*) from public.readiness_items where status not in ('PASS','NOT_APPLICABLE'))) $$;

create function public.week_report(p_week date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_week date := date_trunc('week', p_week)::date; w public.weekly_reports;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','finance']), 'platform owner, admin or finance only');
  select * into w from public.weekly_reports where week_start = v_week;
  return jsonb_build_object('week_start', v_week, 'final', w.week_start is not null, 'numbers', coalesce(w.data->'numbers', app_private.week_numbers(v_week)), 'before', app_private.week_numbers(v_week - 7),
    'risks', coalesce(w.data->'risks', app_private.open_risks()), 'targets', app_private.setting('report_targets'));
end; $$;

-- Once a week, on Monday after 07:00 in San Antonio. The numbers are kept as they were; the email is only queued while its switch is on.
create function public.run_weekly_report(p_now timestamptz default now()) returns date
language plpgsql security definer set search_path = '' as $$
declare v_local timestamp := p_now at time zone 'America/Chicago'; v_week date := date_trunc('week', v_local)::date - 7; n jsonb; k jsonb; t jsonb := app_private.setting('report_targets'); v_text text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if v_local < v_week + 7 + time '07:00' or exists (select 1 from public.weekly_reports where week_start = v_week) then return null; end if;
  n := app_private.week_numbers(v_week); k := app_private.open_risks();
  v_text := format('Week of %s. Delivered %s, failed %s. On time %s (target %s%%). Deliveries per courier hour %s (target %s). Margin %s (target %s%%). Courier net per hour %s (target $%s). Open: %s critical alerts, %s overdue problems, %s money differences, %s go-live items.',
    to_char(v_week, 'Mon FMDD'), n->>'delivered', n->>'failed', coalesce(n->>'on_time_pct' || '%', 'no data'), t->>'on_time_pct', coalesce(n->>'deliveries_per_hour', 'no data'), t->>'deliveries_per_hour', coalesce(n->>'margin_pct' || '%', 'no data'), t->>'margin_pct',
    coalesce('$' || round((n->>'courier_net_hour_cents')::numeric / 100, 2), 'no data'), round((t->>'courier_net_hour_cents')::numeric / 100, 2), k->>'critical_alerts', k->>'overdue_problems', k->>'money_differences', k->>'go_live_items_open');
  insert into public.weekly_reports (week_start, data, summary) values (v_week, jsonb_build_object('numbers', n, 'risks', k), v_text) on conflict do nothing;
  if found and app_private.switch_on('weekly_report') and app_private.setting('alert_contact') ? 'email' then
    insert into public.outbound_messages (kind, channel, template, dedupe_key) values ('report', 'email', 'weekly_report', 'report:' || v_week) on conflict do nothing;
  end if;
  return v_week;
end; $$;

-- ---------------------------------------------------------------- who may call what
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app_private' and p.proname in
    ('booked_windows','courier_hours','promise_fits','free_times','time_words','keep_promise','min_margin','expected_arrivals','free_shift_place','recurring_contact','queue_webhook','week_numbers','open_risks') loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in
    ('free_delivery_times','move_order_time','set_promise','courier_need','open_courier_shift','open_needed_shifts','close_courier_shift','day_shifts','claim_shift','release_shift','shift_places_left','provider_finding_event','set_recurring_contact',
     'create_api_key','list_api_keys','revoke_api_key','set_merchant_webhook','rotate_webhook_secret','resume_merchant_webhook','week_report','reconcile_test_provider') loop
    execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f);
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in
    ('late_risk_sweep','due_test_payouts','test_recon_due','receive_text_reply','receive_text_status','use_api_key','claim_webhooks','finish_webhook','run_weekly_report') loop
    execute format('revoke all on function %s from public, anon, authenticated', f); execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
grant execute on function public.reconcile_test_provider(timestamptz, timestamptz, jsonb, text, text) to service_role;
