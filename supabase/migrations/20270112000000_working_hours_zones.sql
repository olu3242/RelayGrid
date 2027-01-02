-- Working hours that start and end with a button, and delivery zones that open one at a time.
create function pg_temp.patch_work(p_fn regprocedure, p_find text, p_put text, p_times int default 1) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> p_times then raise exception 'patch of %: expected the text % time(s): %', p_fn, p_times, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

-- ---------------------------------------------------------------- working hours
/* One row per turn at work. A courier's turn is also their published hours, which is what dispatch already reads; this table adds who
   pressed start and end. A turn past its planned end is over, whether or not anybody pressed end: no job has to run for that. */
create table public.work_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade, kind text not null check (kind in ('courier','dispatch')),
  started_at timestamptz not null default now(), planned_end timestamptz not null, ended_at timestamptz,
  ended_by uuid references auth.users(id) on delete set null, end_note text check (length(end_note) <= 200),
  check (planned_end > started_at and planned_end - started_at <= interval '14 hours'), check (ended_at is null or ended_at >= started_at));
create unique index work_sessions_one_open on public.work_sessions (user_id, kind) where ended_at is null;
create index work_sessions_started_idx on public.work_sessions (started_at desc);
create index work_sessions_ended_by_fk_idx on public.work_sessions (ended_by);
alter table public.work_sessions enable row level security;
revoke all on public.work_sessions from anon, authenticated;
grant select on public.work_sessions to authenticated, service_role;
create policy work_sessions_read on public.work_sessions for select to authenticated using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

create function app_private.ask_replan(p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare t uuid;
begin
  for t in select id from public.territories x where status in ('pilot','active') or exists (select 1 from public.delivery_orders o where o.territory_id = x.id and o.status = 'ready_for_pickup' and o.route_id is null) loop
    perform app_private.request_replan(t, p_reason);
  end loop;
end; $$;

/* Start, or change the end while working. A courier's hours that are already published are stretched, never doubled, so a shift they took stays theirs. */
create function public.start_work(p_kind text, p_until timestamptz) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_why text[]; v_until timestamptz := date_trunc('minute', p_until); a public.courier_availability; v_next timestamptz; v_id uuid;
begin
  perform app_private.require(v_uid is not null and app_private.current_user_active(), 'sign in first', '42501');
  perform app_private.require(p_kind in ('courier','dispatch'), 'unknown kind of work', '22023');
  perform app_private.require(v_until > now() + interval '14 minutes' and v_until <= now() + interval '14 hours', 'choose an end between 15 minutes and 14 hours from now', '22023');
  perform pg_advisory_xact_lock(hashtext('work:' || v_uid));
  if p_kind = 'dispatch' then
    perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  else
    perform app_private.require(exists (select 1 from public.courier_profiles where user_id = v_uid), 'save your vehicle and profile first', '22023');
    v_why := app_private.courier_ineligibility(v_uid);
    perform app_private.require(cardinality(v_why) = 0, 'you cannot start yet: ' || array_to_string(v_why, '; '), '22023');
    select * into a from public.courier_availability where courier_user_id = v_uid and upper(during) > now() and lower(during) < v_until order by lower(during) limit 1 for update;
    begin
      if a.id is null then insert into public.courier_availability (courier_user_id, during) values (v_uid, tstzrange(now(), v_until));
      else
        select min(lower(during)) into v_next from public.courier_availability where courier_user_id = v_uid and lower(during) >= upper(a.during);
        v_until := greatest(upper(a.during), least(v_until, v_next));                 -- hours already promised are not shortened here; ending is its own button
        update public.courier_availability set during = tstzrange(least(lower(a.during), now()), v_until) where id = a.id;
        perform app_private.ask_replan('courier_available');
      end if;
    exception when check_violation then raise exception 'that would be more than 14 hours in one go' using errcode = '22023';
    end;
  end if;
  update public.work_sessions set ended_at = planned_end, end_note = 'the planned time was over' where user_id = v_uid and kind = p_kind and ended_at is null and planned_end <= now();
  update public.work_sessions set planned_end = v_until where user_id = v_uid and kind = p_kind and ended_at is null and v_until - started_at <= interval '14 hours' returning id into v_id;
  if v_id is null then
    perform app_private.require(not exists (select 1 from public.work_sessions where user_id = v_uid and kind = p_kind and ended_at is null), 'that would be more than 14 hours in one go', '22023');
    insert into public.work_sessions (user_id, kind, planned_end) values (v_uid, p_kind, v_until) returning id into v_id;
    perform app_private.audit(null, 'work.started', 'work_session', v_id::text, null, jsonb_build_object('kind', p_kind, 'until', v_until));
  else perform app_private.audit(null, 'work.end_changed', 'work_session', v_id::text, null, jsonb_build_object('kind', p_kind, 'until', v_until)); end if;
  return v_until;
end; $$;

-- No new work from now on. What the courier accepted stays theirs; offers they did not answer go to somebody else.
create function app_private.end_work_core(p_user uuid, p_kind text, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.work_sessions; v_left int := 0; x record;
begin
  perform pg_advisory_xact_lock(hashtext('work:' || p_user));
  select * into s from public.work_sessions where user_id = p_user and kind = p_kind and ended_at is null and planned_end > now() for update;
  perform app_private.require(s.id is not null or (p_kind = 'courier' and exists (select 1 from public.courier_availability where courier_user_id = p_user and during @> now())), 'these hours are already over', '22023');
  update public.work_sessions set ended_at = now(), ended_by = app_private.actor_id(), end_note = nullif(left(trim(coalesce(p_note, '')), 200), '') where id = s.id;
  if p_kind = 'courier' then
    perform 1 from public.routes where id in (select route_id from public.route_offers where courier_user_id = p_user and status = 'open' union select route_id from public.route_additions where courier_user_id = p_user and status = 'open') order by id for update;
    for x in update public.route_offers set status = 'expired', responded_at = now() where courier_user_id = p_user and status = 'open' returning route_id loop
      perform app_private.reopen_route_if_unoffered(x.route_id, 'the courier ended their hours');
    end loop;
    for x in update public.route_additions q set status = 'expired', responded_at = now() from public.delivery_orders d where d.id = q.order_id and q.courier_user_id = p_user and q.status = 'open' returning d.territory_id loop
      perform app_private.request_replan(x.territory_id, 'addition_expired');
    end loop;
    update public.courier_availability set during = tstzrange(lower(during), now()) where courier_user_id = p_user and during @> now() and lower(during) < now();
    delete from public.courier_availability where courier_user_id = p_user and lower(during) = now();
    select count(*) into v_left from public.routes where courier_user_id = p_user and status in ('assigned','in_progress');
  end if;
  perform app_private.audit(null, 'work.ended', 'work_session', s.id::text, null, jsonb_build_object('kind', p_kind, 'user', p_user, 'note', p_note, 'routes_left', v_left));
  return jsonb_build_object('routes_left', v_left, 'dispatchers_left', (select count(*) from public.work_sessions where kind = 'dispatch' and ended_at is null and planned_end > now()),
    'couriers_working', (select count(*) from public.work_sessions where kind = 'courier' and ended_at is null and planned_end > now()));
end; $$;
create function public.end_work(p_kind text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null and p_kind in ('courier','dispatch'), 'sign in first', '42501');
  return app_private.end_work_core((select auth.uid()), p_kind, null);
end; $$;
-- Dispatch may end a courier's hours, with a reason the courier sees. It cannot start them: working is the courier's own choice.
create function public.end_courier_work(p_user uuid, p_reason text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) between 5 and 200, 'write a short reason: the courier sees it', '22023');
  return app_private.end_work_core(p_user, 'courier', p_reason);
end; $$;

-- Hours cut short or given back elsewhere (a rescue, a shift returned) end the turn too, so that the two never disagree.
create function app_private.hours_end_work() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.during @> now() and (tg_op = 'DELETE' or upper(new.during) <= now()) then
    update public.work_sessions set ended_at = now(), ended_by = app_private.actor_id(), end_note = 'the published hours ended' where user_id = old.courier_user_id and kind = 'courier' and ended_at is null and planned_end > now();
  end if;
  return null;
end; $$;
create trigger courier_availability_ends_work after update or delete on public.courier_availability for each row execute function app_private.hours_end_work();

create function public.work_board() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  return jsonb_build_object(
    'dispatch', (select coalesce(jsonb_agg(jsonb_build_object('name', coalesce(public.person_name(s.user_id), 'dispatcher'), 'since', s.started_at, 'until', s.planned_end) order by s.started_at), '[]') from public.work_sessions s where s.kind = 'dispatch' and s.ended_at is null and s.planned_end > now()),
    'couriers', (select coalesce(jsonb_agg(to_jsonb(y) order by y.place, y.name), '[]') from (
      select c.user_id id, coalesce(public.person_name(c.user_id), 'courier') name, s.started_at since, coalesce(s.planned_end, upper(a.during)) until, r.n routes,
        case when s.id is not null then 'working' when a.id is not null then 'planned' else 'finishing' end state, case when s.id is not null then 1 when a.id is not null then 2 else 3 end place
        from public.courier_profiles c left join public.work_sessions s on s.user_id = c.user_id and s.kind = 'courier' and s.ended_at is null and s.planned_end > now()
        left join public.courier_availability a on a.courier_user_id = c.user_id and a.during @> now()
        left join lateral (select count(*)::int n from public.routes q where q.courier_user_id = c.user_id and q.status in ('assigned','in_progress')) r on true
       where s.id is not null or a.id is not null or r.n > 0) y),
    'ended', (select coalesce(jsonb_agg(to_jsonb(z) order by z.at desc), '[]') from (select coalesce(public.person_name(s.user_id), s.kind) name, s.kind, s.started_at since, least(coalesce(s.ended_at, s.planned_end), s.planned_end) at, s.end_note note
      from public.work_sessions s where (s.ended_at is not null or s.planned_end <= now()) and s.started_at > now() - interval '24 hours' order by s.started_at desc limit 12) z));
end; $$;

-- ---------------------------------------------------------------- delivery zones
/* A zone is a territory with a plan. Limits count only for a zone that has one, so the area open today goes on as before. */
create table public.zone_plans (
  territory_id uuid primary key references public.territories(id) on delete cascade,
  phase int not null default 1 check (phase between 1 and 9), focus text check (length(focus) <= 200),
  center_lat numeric(9,6), center_lng numeric(9,6),
  max_miles numeric(4,1) not null check (max_miles between 1 and 30), opens time not null, closes time not null check (closes > opens),
  max_orders_per_day int not null check (max_orders_per_day between 1 and 1000), goal_orders_per_day int not null check (goal_orders_per_day between 1 and 1000),
  anchors_needed int not null check (anchors_needed between 0 and 50), prospects_goal int not null check (prospects_goal between 0 and 500),
  contribution_cents int not null check (contribution_cents between 0 and 10000), overhead_cents int not null check (overhead_cents between 0 and 1000000), updated_at timestamptz not null default now());
-- What a delivery partner asks for a zone, typed in by a person from the partner's own answer.
create table public.zone_quotes (
  id uuid primary key default gen_random_uuid(), territory_id uuid not null references public.territories(id) on delete cascade,
  provider text not null check (length(provider) between 2 and 80), price_cents int not null check (price_cents between 1 and 20000), per_day int not null check (per_day between 1 and 5000),
  valid_until date not null, note text check (length(note) <= 300), recorded_by uuid references auth.users(id) on delete set null, created_at timestamptz not null default now());
create index zone_quotes_territory_idx on public.zone_quotes (territory_id, created_at desc);
create index zone_quotes_recorded_by_fk_idx on public.zone_quotes (recorded_by);
alter table public.zone_plans enable row level security; alter table public.zone_quotes enable row level security;
revoke all on public.zone_plans, public.zone_quotes from anon, authenticated;
grant select on public.zone_plans, public.zone_quotes to authenticated, service_role;
create policy zone_plans_read on public.zone_plans for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create policy zone_quotes_read on public.zone_quotes for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));

/* The four zones proposed for San Antonio, as plans: a draft takes no orders and is shown to nobody outside. The targets are the founder's
   assumptions, not results. A migration alone creates no area: this runs when somebody asks for it, and adds only what is missing. */
create function app_private.propose_zones() returns int language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  with z(name, phase, focus, lat, lng, zips) as (values
    ('Medical Center', 1, 'Catering, corporate lunches, restaurants, office deliveries', 29.508, -98.577, array['78229','78240']),
    ('Brooks / City Base', 2, 'Catering, local businesses, residential deliveries', 29.349, -98.441, array['78235','78223']),
    ('Stone Oak', 2, 'Restaurants, grocery, specialty retail', 29.645, -98.460, array['78258']),
    ('Downtown / Pearl', 3, 'Restaurants, hotels, events and catering', 29.433, -98.486, array['78205','78215'])),
  t as (insert into public.territories (name, status) select name, 'draft' from z where not exists (select 1 from public.territories x where lower(x.name) = lower(z.name)) returning id, name),
  p as (insert into public.zone_plans (territory_id, phase, focus, center_lat, center_lng, max_miles, opens, closes, max_orders_per_day, goal_orders_per_day, anchors_needed, prospects_goal, contribution_cents, overhead_cents)
    select t.id, z.phase, z.focus, z.lat, z.lng, 5, '10:00', '15:00', 50, 25, 3, 20, 500, 2500 from t join z using (name))
  insert into public.territory_service_areas (territory_id, postal_code) select t.id, unnest(z.zips) from t join z using (name);
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

-- Why this order cannot be taken by its zone; null when it can. Returns always can.
create function app_private.zone_refusal(o public.delivery_orders) returns text language plpgsql stable security definer set search_path = '' as $$
declare p public.zone_plans; v_name text; v_s timestamp; v_e timestamp; v_miles numeric; v_day date;
begin
  select * into p from public.zone_plans where territory_id = o.territory_id;
  if not found or o.return_of_order_id is not null then return null; end if;
  select name into v_name from public.territories where id = o.territory_id;
  v_e := coalesce(o.window_end, now()) at time zone 'America/Chicago'; v_s := coalesce(o.window_start, o.window_end, now()) at time zone 'America/Chicago'; v_day := v_e::date;
  if (o.window_end is not null or o.status = 'confirmed') and (v_s::date <> v_day or v_s::time < p.opens or v_e::time > p.closes) then         -- a draft without a time may be prepared at any hour
    return format(case when o.window_end is null then 'we deliver in %s from %s to %s: book in those hours, or choose a time in them' else 'we deliver in %s from %s to %s: choose a time in those hours' end, v_name, to_char(p.opens, 'FMHH12:MI AM'), to_char(p.closes, 'FMHH12:MI AM')); end if;
  if o.pickup_lat is not null and o.pickup_lng is not null and o.dropoff_lat is not null and o.dropoff_lng is not null then
    v_miles := app_private.road_miles(o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng);
    if v_miles > p.max_miles then return format('this delivery is about %s miles; in %s we go up to %s', round(v_miles, 1), v_name, trim_scale(p.max_miles)); end if;
  end if;
  if (select count(*) from public.delivery_orders d where d.territory_id = o.territory_id and d.id <> o.id and d.status not in ('draft','quoted','cancelled') and d.return_of_order_id is null
        and (coalesce(d.window_end, d.created_at) at time zone 'America/Chicago')::date = v_day) >= p.max_orders_per_day then return format('%s is full on that day: choose another day', v_name); end if;
  return null;
end; $$;
create function app_private.enforce_zone() returns trigger language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  if tg_op = 'UPDATE' and not (new.status in ('draft','quoted','confirmed') and (new.status = 'confirmed' and old.status <> 'confirmed'
       or (new.window_start, new.window_end, new.pickup_lat, new.pickup_lng, new.dropoff_lat, new.dropoff_lng, new.territory_id) is distinct from (old.window_start, old.window_end, old.pickup_lat, old.pickup_lng, old.dropoff_lat, old.dropoff_lng, old.territory_id))) then return new; end if;
  if new.status = 'confirmed' and new.territory_id is not null then perform pg_advisory_xact_lock(hashtext('zone:' || new.territory_id)); end if;   -- two bookings at once cannot both take the last place
  v := app_private.zone_refusal(new);
  if v is not null then raise exception '%', v using errcode = '22023'; end if;
  return new;
end; $$;
create trigger delivery_orders_zone before insert or update on public.delivery_orders for each row execute function app_private.enforce_zone();
-- Times offered to choose from are ones an open zone delivers in.
create function app_private.in_zone_hours(p_start timestamptz, p_end timestamptz) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.territories t left join public.zone_plans p on p.territory_id = t.id where t.status in ('pilot','active') and (p.territory_id is null
    or ((p_start at time zone 'America/Chicago')::time >= p.opens and (p_end at time zone 'America/Chicago')::time <= p.closes and (p_start at time zone 'America/Chicago')::date = (p_end at time zone 'America/Chicago')::date))) $$;
select pg_temp.patch_work('app_private.free_times(int,uuid)', $q$if app_private.courier_hours(t, t + interval '2 hours') > 0 and$q$, $q$if app_private.in_zone_hours(t, t + interval '2 hours') and app_private.courier_hours(t, t + interval '2 hours') > 0 and$q$);
select pg_temp.patch_work('public.delivery_time_options(int)', $q$if app_private.courier_hours(f.s, f.e) >= 1 and$q$, $q$if app_private.in_zone_hours(f.s, f.e) and app_private.courier_hours(f.s, f.e) >= 1 and$q$);
-- A paused zone still has its booked orders planned when a courier becomes free.
select pg_temp.patch_work('app_private.replan_on_event()', $q$for t in select id from public.territories where status in ('pilot','active') loop perform app_private.request_replan(t, 'courier_available'); end loop;$q$, $q$perform app_private.ask_replan('courier_available');$q$);

create function public.zone_board() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  return (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'status', case t.status when 'active' then 'open' when 'pilot' then 'open' when 'suspended' then 'paused' else 'planned' end,
      'zips', z.zips, 'plan', to_jsonb(p) - 'territory_id', 'prospects', m.prospects, 'anchors', m.anchors, 'promised_per_day', m.promised, 'quote', q.q, 'orders_today', o.today, 'waiting', o.waiting,
      'average_price_cents', o.price) order by t.status in ('pilot','active') desc, p.phase nulls last, t.name), '[]')
    from public.territories t left join public.zone_plans p on p.territory_id = t.id
    cross join lateral (select coalesce(array_agg(a.postal_code order by a.postal_code), '{}') zips from public.territory_service_areas a where a.territory_id = t.id) z
    cross join lateral (select count(*) filter (where x.pipeline_stage <> 'INACTIVE')::int prospects, count(*) filter (where x.pipeline_stage in ('PILOT_COMMITTED','ONBOARDING','ACTIVE'))::int anchors,
        coalesce(sum(x.est_daily_orders) filter (where x.pipeline_stage in ('PILOT_COMMITTED','ONBOARDING','ACTIVE')), 0)::int promised from public.merchant_prospects x where x.postal_code = any(z.zips)) m
    left join lateral (select jsonb_build_object('provider', y.provider, 'price_cents', y.price_cents, 'per_day', y.per_day, 'valid_until', y.valid_until, 'note', y.note, 'valid', y.valid_until >= (now() at time zone 'America/Chicago')::date) q
        from public.zone_quotes y where y.territory_id = t.id order by y.created_at desc limit 1) q on true
    cross join lateral (select count(*) filter (where d.status not in ('draft','quoted','cancelled') and (coalesce(d.window_end, d.created_at) at time zone 'America/Chicago')::date = (now() at time zone 'America/Chicago')::date)::int today,
        count(*) filter (where d.status = 'ready_for_pickup' and d.route_id is null)::int waiting, round(avg(d.quoted_price_cents) filter (where d.status not in ('draft','quoted','cancelled') and d.created_at > now() - interval '30 days'))::int price
        from public.delivery_orders d where d.territory_id = t.id and d.return_of_order_id is null) o);
end; $$;

create function app_private.zone_writer() returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only', '42501');
  perform app_private.assert_privileged_session();
  perform pg_advisory_xact_lock(hashtext('zones'));
end; $$;
-- One ZIP code is served by one open zone: otherwise nobody could say whose limits count.
create function app_private.zone_clash(p_zone uuid, p_zips text[]) returns text language sql stable security definer set search_path = '' as $$
  select string_agg(distinct a.postal_code || ' (' || t.name || ')', ', ') from public.territory_service_areas a join public.territories t on t.id = a.territory_id
   where t.id <> p_zone and t.status in ('pilot','active') and a.postal_code = any(p_zips) $$;

create function public.save_zone(p_zone uuid, p jsonb) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid := p_zone; v_name text := trim(p->>'name'); v_zips text[]; v_before jsonb; v_clash text;
begin
  perform app_private.zone_writer();
  select array_agg(distinct x order by x) into v_zips from unnest(regexp_split_to_array(trim(coalesce(p->>'zips', '')), '[^0-9]+')) x where x <> '';
  perform app_private.require(length(v_name) between 2 and 80, 'give the zone a name', '22023');
  perform app_private.require(cardinality(v_zips) between 1 and 60 and not exists (select 1 from unnest(v_zips) x where x !~ '^[0-9]{5}$'), 'write one or more five-digit ZIP codes', '22023');
  perform app_private.require((p->>'closes')::time > (p->>'opens')::time, 'the zone must close after it opens', '22023');
  perform app_private.require(not exists (select 1 from public.territories where lower(name) = lower(v_name) and id is distinct from p_zone), 'another zone has this name', '22023');
  if v_id is null then insert into public.territories (name, status) values (v_name, 'draft') returning id into v_id;
  else
    select to_jsonb(z) into v_before from public.zone_plans z where territory_id = v_id;
    update public.territories set name = v_name where id = v_id;
    perform app_private.require(found, 'zone not found', 'P0002');
    if exists (select 1 from public.territories where id = v_id and status in ('pilot','active')) then
      v_clash := app_private.zone_clash(v_id, v_zips); perform app_private.require(v_clash is null, 'another open zone already serves ' || coalesce(v_clash, ''), '22023'); end if;
  end if;
  delete from public.territory_service_areas where territory_id = v_id and postal_code <> all(v_zips);
  insert into public.territory_service_areas (territory_id, postal_code) select v_id, unnest(v_zips) on conflict do nothing;
  insert into public.zone_plans (territory_id, phase, focus, max_miles, opens, closes, max_orders_per_day, goal_orders_per_day, anchors_needed, prospects_goal, contribution_cents, overhead_cents)
  values (v_id, (p->>'phase')::int, nullif(trim(p->>'focus'), ''), (p->>'max_miles')::numeric, (p->>'opens')::time, (p->>'closes')::time, (p->>'max_orders_per_day')::int, (p->>'goal_orders_per_day')::int,
    (p->>'anchors_needed')::int, (p->>'prospects_goal')::int, (p->>'contribution_cents')::int, (p->>'overhead_cents')::int)
  on conflict (territory_id) do update set phase = excluded.phase, focus = excluded.focus, max_miles = excluded.max_miles, opens = excluded.opens, closes = excluded.closes, max_orders_per_day = excluded.max_orders_per_day,
    goal_orders_per_day = excluded.goal_orders_per_day, anchors_needed = excluded.anchors_needed, prospects_goal = excluded.prospects_goal, contribution_cents = excluded.contribution_cents, overhead_cents = excluded.overhead_cents, updated_at = now();
  perform app_private.audit(app_private.platform_org_id(), 'zone.saved', 'territory', v_id::text, v_before, p || jsonb_build_object('zips', v_zips));
  return v_id;
exception when check_violation then raise exception 'one of these numbers is out of range' using errcode = '22023';
end; $$;

create function public.add_proposed_zones() returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.zone_writer();
  perform app_private.require(app_private.propose_zones() > 0, 'these zones are already here', '22023');
  perform app_private.audit(app_private.platform_org_id(), 'zone.proposed_added', 'territory', null);
end; $$;

create function public.record_zone_quote(p_zone uuid, p_provider text, p_price_cents int, p_per_day int, p_valid_until date, p_note text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.zone_writer();
  perform app_private.require(exists (select 1 from public.territories where id = p_zone), 'zone not found', 'P0002');
  perform app_private.require(length(trim(coalesce(p_provider, ''))) >= 2 and p_price_cents between 1 and 20000 and p_per_day between 1 and 5000 and p_valid_until >= (now() at time zone 'America/Chicago')::date,
    'write who quoted, the price per delivery, how many a day, and a date that is not over', '22023');
  insert into public.zone_quotes (territory_id, provider, price_cents, per_day, valid_until, note, recorded_by) values (p_zone, trim(p_provider), p_price_cents, p_per_day, p_valid_until, nullif(trim(p_note), ''), (select auth.uid()));
  perform app_private.audit(app_private.platform_org_id(), 'zone.quote_recorded', 'territory', p_zone::text, null, jsonb_build_object('provider', trim(p_provider), 'price_cents', p_price_cents, 'per_day', p_per_day, 'valid_until', p_valid_until));
end; $$;

-- What is missing before a zone should open. It advises; the owner decides and says why.
create function app_private.zone_missing(p_zone uuid) returns text[] language sql stable security definer set search_path = '' as $$
  select array_remove(array[
    case when p.territory_id is null then 'it has no plan' end,
    case when p.anchors_needed > n.anchors then format('%s of %s anchor merchants committed', n.anchors, p.anchors_needed) end,
    case when not exists (select 1 from public.zone_quotes q where q.territory_id = t.id and q.valid_until >= (now() at time zone 'America/Chicago')::date) then 'no valid price from a delivery partner' end], null)
    from public.territories t left join public.zone_plans p on p.territory_id = t.id
    cross join lateral (select count(*) anchors from public.merchant_prospects x join public.territory_service_areas a on a.postal_code = x.postal_code and a.territory_id = t.id where x.pipeline_stage in ('PILOT_COMMITTED','ONBOARDING','ACTIVE')) n
   where t.id = p_zone $$;
create function public.open_zone(p_zone uuid, p_reason text, p_pause_others boolean) returns text[] language plpgsql security definer set search_path = '' as $$
declare v_missing text[]; v_others text[]; v_clash text; v_note text := trim(coalesce(p_reason, ''));
begin
  perform app_private.require(app_private.is_platform_role(array['owner']), 'only the owner opens a zone', '42501');
  perform app_private.zone_writer();
  perform app_private.require(exists (select 1 from public.territories where id = p_zone and status in ('draft','suspended')), 'this zone is already open', '22023');
  v_missing := app_private.zone_missing(p_zone);
  perform app_private.require(length(v_note) between case when cardinality(v_missing) > 0 then 15 else 5 end and 500, case when cardinality(v_missing) > 0 then 'something is missing (' || array_to_string(v_missing, '; ') || '): write in a sentence why you open anyway' else 'write a short reason' end, '22023');
  if p_pause_others then
    with x as (update public.territories set status = 'suspended' where id <> p_zone and status in ('pilot','active') returning name) select array_agg(name) into v_others from x;
  end if;
  select app_private.zone_clash(p_zone, array_agg(postal_code)) into v_clash from public.territory_service_areas where territory_id = p_zone;
  perform app_private.require(v_clash is null, 'another open zone already serves ' || coalesce(v_clash, '') || ': pause it first', '22023');
  update public.territories set status = 'pilot' where id = p_zone;
  perform app_private.audit(app_private.platform_org_id(), 'zone.opened', 'territory', p_zone::text, null, jsonb_build_object('reason', v_note, 'missing', v_missing, 'paused', v_others));
  return coalesce(v_others, '{}');
end; $$;
create function public.pause_zone(p_zone uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.zone_writer();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) between 5 and 500, 'write a short reason', '22023');
  update public.territories set status = 'suspended' where id = p_zone and status in ('pilot','active');
  perform app_private.require(found, 'this zone is not open', '22023');
  perform app_private.audit(app_private.platform_org_id(), 'zone.paused', 'territory', p_zone::text, null, jsonb_build_object('reason', trim(p_reason)));
end; $$;

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app_private' and p.proname in ('ask_replan','end_work_core','hours_end_work','zone_refusal','enforce_zone','in_zone_hours','zone_writer','zone_clash','zone_missing','propose_zones') loop
    execute format('revoke all on function %s from public, anon, authenticated', f); end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('start_work','end_work','end_courier_work','work_board','zone_board','add_proposed_zones','save_zone','record_zone_quote','open_zone','pause_zone') loop
    execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f); end loop;
end $$;
