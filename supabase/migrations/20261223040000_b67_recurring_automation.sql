-- B67: recurring-order automation. Before B67 generation ran only when operations pressed a button, counted re-runs as new
-- orders, had no pause window, no holiday override, no schedule version and no record of why a date produced nothing.
--
-- * recurring_schedules.version increments whenever the recurrence or template changes (contract versioning); every
--   generation records the version it used.
-- * Pause windows (paused_from..paused_until) and dated overrides (organization-wide holidays or one schedule) skip dates.
-- * recurring_generation_log: exactly one row per (schedule, local date) — created / skipped_* / failed — so a re-run, a
--   cron retry or two workers cannot create a second order or a second log row.
-- * generate_due_recurring_orders(): the timer. The worker tick calls it; it generates the next recurring_lead_days local
--   dates (America/Chicago by default, per schedule time zone), never today's or past windows.
-- Local windows are converted with AT TIME ZONE, so daylight-saving transitions keep the merchant's wall-clock window.

alter table public.recurring_schedules
  add column version int not null default 1,
  add column paused_from date,
  add column paused_until date,
  add constraint recurring_pause_range check (paused_until is null or paused_from is null or paused_until >= paused_from),
  add constraint recurring_end_after_start check (ends_on is null or ends_on >= starts_on);

create or replace function app_private.recurring_schedule_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.template, new.days_of_week, new.window_start_local, new.window_end_local, new.timezone, new.starts_on, new.ends_on)
     is distinct from (old.template, old.days_of_week, old.window_start_local, old.window_end_local, old.timezone, old.starts_on, old.ends_on) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end; $$;
create trigger recurring_schedules_version before update on public.recurring_schedules
  for each row execute function app_private.recurring_schedule_version();

create table public.recurring_overrides (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  schedule_id uuid references public.recurring_schedules(id) on delete cascade,     -- null: every schedule of the organization
  on_date date not null,
  action text not null default 'skip' check (action in ('skip')),
  reason text not null check (length(trim(reason)) >= 3),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index recurring_overrides_one on public.recurring_overrides
  (organization_id, coalesce(schedule_id, '00000000-0000-0000-0000-000000000000'::uuid), on_date);
create index recurring_overrides_schedule_idx on public.recurring_overrides(schedule_id);
create index recurring_overrides_created_by_idx on public.recurring_overrides(created_by);
alter table public.recurring_overrides enable row level security;
revoke all on public.recurring_overrides from anon, authenticated;
grant select on public.recurring_overrides to authenticated;
create policy recurring_overrides_read on public.recurring_overrides for select to authenticated
  using (app_private.is_org_member(organization_id) or app_private.is_platform_role(array['owner','admin','dispatcher']));

create table public.recurring_generation_log (
  schedule_id uuid not null references public.recurring_schedules(id) on delete cascade,
  on_date date not null,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  schedule_version int not null,
  outcome text not null check (outcome in ('created','skipped_paused','skipped_override','failed')),
  order_id uuid references public.delivery_orders(id) on delete set null,
  detail text,
  created_at timestamptz not null default now(),
  primary key (schedule_id, on_date)
);
create index recurring_generation_log_org_idx on public.recurring_generation_log(organization_id, on_date);
create index recurring_generation_log_order_idx on public.recurring_generation_log(order_id);
alter table public.recurring_generation_log enable row level security;
revoke all on public.recurring_generation_log from anon, authenticated;
grant select on public.recurring_generation_log to authenticated;
create policy recurring_generation_log_read on public.recurring_generation_log for select to authenticated
  using (app_private.is_org_member(organization_id) or app_private.is_platform_role(array['owner','admin','dispatcher']));

insert into app_private.settings (key, value) values ('recurring_lead_days', '1') on conflict (key) do nothing;

------------------------------------------------------------------------------------------------------------------------
-- Commands
------------------------------------------------------------------------------------------------------------------------
create or replace function public.pause_recurring_schedule(p_id uuid, p_from date, p_until date, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules;
begin
  select * into s from public.recurring_schedules where id = p_id for update;
  perform app_private.require(found and (app_private.has_org_role(s.organization_id, array['owner','admin','dispatcher'])
    or app_private.is_platform_role(array['owner','admin','dispatcher'])), 'schedule not found', 'P0002');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  perform app_private.require(p_from is null or p_until is null or p_until >= p_from, 'pause must end on or after it starts', '22023');
  update public.recurring_schedules set paused_from = p_from, paused_until = p_until where id = p_id;
  perform app_private.audit(s.organization_id, case when p_from is null then 'recurring_schedule.resumed' else 'recurring_schedule.paused' end,
    'recurring_schedule', p_id::text, jsonb_build_object('paused_from', s.paused_from, 'paused_until', s.paused_until),
    jsonb_build_object('paused_from', p_from, 'paused_until', p_until, 'reason', trim(p_reason)));
end; $$;

create or replace function public.set_recurring_override(p_org uuid, p_schedule uuid, p_date date, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher'])
    or app_private.is_platform_role(array['owner','admin','dispatcher']), 'not permitted');
  perform app_private.require(p_schedule is null or exists (select 1 from public.recurring_schedules where id = p_schedule and organization_id = p_org),
    'schedule not found', 'P0002');
  insert into public.recurring_overrides (organization_id, schedule_id, on_date, reason, created_by)
  values (p_org, p_schedule, p_date, trim(p_reason), (select auth.uid()))
  on conflict (organization_id, coalesce(schedule_id, '00000000-0000-0000-0000-000000000000'::uuid), on_date) do update set reason = excluded.reason
  returning id into v_id;
  perform app_private.audit(p_org, 'recurring_override.set', 'recurring_override', v_id::text, null,
    jsonb_build_object('schedule', p_schedule, 'on_date', p_date, 'reason', trim(p_reason)));
  return v_id;
end; $$;

create or replace function public.clear_recurring_override(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare o public.recurring_overrides;
begin
  select * into o from public.recurring_overrides where id = p_id;
  perform app_private.require(found and (app_private.has_org_role(o.organization_id, array['owner','admin','dispatcher'])
    or app_private.is_platform_role(array['owner','admin','dispatcher'])), 'override not found', 'P0002');
  delete from public.recurring_overrides where id = p_id;
  perform app_private.audit(o.organization_id, 'recurring_override.cleared', 'recurring_override', p_id::text, to_jsonb(o), null);
end; $$;

------------------------------------------------------------------------------------------------------------------------
-- Generation: one log row and at most one order per (schedule, local date)
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.generate_recurring_for(s public.recurring_schedules, p_date date) returns text
language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_outcome text; v_detail text;
begin
  if exists (select 1 from public.recurring_generation_log where schedule_id = s.id and on_date = p_date) then return 'duplicate'; end if;
  if s.paused_from is not null and p_date >= s.paused_from and (s.paused_until is null or p_date <= s.paused_until) then
    v_outcome := 'skipped_paused';
  elsif exists (select 1 from public.recurring_overrides o where o.organization_id = s.organization_id and o.on_date = p_date
                  and (o.schedule_id is null or o.schedule_id = s.id)) then
    v_outcome := 'skipped_override';
    select reason into v_detail from public.recurring_overrides o where o.organization_id = s.organization_id and o.on_date = p_date
      and (o.schedule_id is null or o.schedule_id = s.id) order by o.schedule_id nulls last limit 1;
  else
    begin
      if (select auth.uid()) is null then   -- timer path: attributed to the schedule owner
        perform set_config('app.actor_user_id', coalesce(s.created_by::text, ''), true);
      end if;
      v_order := app_private.create_order_core(s.organization_id,
        s.template || jsonb_build_object('window_start', (p_date + s.window_start_local) at time zone s.timezone,
                                         'window_end', (p_date + s.window_end_local) at time zone s.timezone,
                                         'service_level', 'scheduled', 'recurring_schedule_id', s.id, 'allow_duplicate_reference', true),
        'recurring:' || s.id || ':' || p_date, 'recurring', null);
      v_outcome := 'created';
    exception when others then
      v_outcome := 'failed'; v_detail := left(sqlerrm, 500);
    end;
  end if;
  insert into public.recurring_generation_log (schedule_id, on_date, organization_id, schedule_version, outcome, order_id, detail)
  values (s.id, p_date, s.organization_id, s.version, v_outcome, v_order, v_detail)
  on conflict (schedule_id, on_date) do nothing;
  if not found then return 'duplicate'; end if;
  if v_outcome = 'failed' then
    perform app_private.emit('recurring.generation_failed', s.organization_id, s.id::text,
      jsonb_build_object('on_date', p_date, 'error', v_detail, 'schedule_version', s.version));
  end if;
  return v_outcome;
end; $$;
revoke all on function app_private.generate_recurring_for(public.recurring_schedules, date) from public;

create or replace function public.generate_recurring_orders(p_date date)
returns int language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules; v_n int := 0;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'not permitted');
  for s in select * from public.recurring_schedules where active and p_date >= starts_on and (ends_on is null or p_date <= ends_on)
             and extract(dow from p_date)::int = any(days_of_week) order by id loop
    if app_private.generate_recurring_for(s, p_date) = 'created' then v_n := v_n + 1; end if;   -- re-runs count nothing
  end loop;
  return v_n;
end; $$;

-- Timer (worker tick, service only): the next recurring_lead_days local dates of each schedule's own time zone.
create or replace function public.generate_due_recurring_orders() returns int
language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules; v_n int := 0; v_lead int := greatest(1, least(14, coalesce((app_private.setting('recurring_lead_days'))::int, 1)));
        v_day date; v_today date;
begin
  perform app_private.require((select auth.uid()) is null, 'the recurring timer runs as the service only');
  for s in select * from public.recurring_schedules where active order by id loop
    v_today := (now() at time zone s.timezone)::date;
    for i in 1..v_lead loop
      v_day := v_today + i;
      if v_day >= s.starts_on and (s.ends_on is null or v_day <= s.ends_on) and extract(dow from v_day)::int = any(s.days_of_week) then
        if app_private.generate_recurring_for(s, v_day) = 'created' then v_n := v_n + 1; end if;
      end if;
    end loop;
  end loop;
  return v_n;
end; $$;

revoke all on function public.pause_recurring_schedule(uuid, date, date, text), public.set_recurring_override(uuid, uuid, date, text),
  public.clear_recurring_override(uuid), public.generate_due_recurring_orders() from public, anon;
grant execute on function public.pause_recurring_schedule(uuid, date, date, text), public.set_recurring_override(uuid, uuid, date, text),
  public.clear_recurring_override(uuid) to authenticated, service_role;
grant execute on function public.generate_due_recurring_orders() to service_role;

-- WF03: generation is now timer-driven (worker tick) and idempotent; skipped dates are recorded, not silent.
update public.workflow_steps set automation = 'AUTOMATED_LOCAL',
       note = 'worker tick runs generate_due_recurring_orders (next recurring_lead_days local dates); one log row per schedule and date'
 where definition_code = 'WF03' and step_key = 'order_generation';

-- A failed generation puts the schedule's WF03 instance into "waiting" with a visible next action (workflow monitor).
insert into public.workflow_steps (definition_code, definition_version, seq, step_key, name, source, match_value, kind, automation,
  starts, terminal_status, outcome, waits_for, owner_role, note, advances)
select definition_code, definition_version, (select max(seq) + 1 from public.workflow_steps s where s.definition_code = 'WF03' and s.definition_version = d.definition_version),
       'generation_failed', 'Order generation failed', 'event', 'recurring.generation_failed', 'event', 'AUTOMATED_LOCAL',
       false, null, null, 'Operations fixes the schedule (owner or template) and re-runs generation for the date', 'ops',
       'recorded in recurring_generation_log with the error', true
  from (select distinct definition_code, definition_version from public.workflow_steps where definition_code = 'WF03') d;
