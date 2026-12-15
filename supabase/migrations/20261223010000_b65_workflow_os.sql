-- B65 Workflow OS / Flow orchestration.
-- One shared persistent execution model, no new infrastructure:
--   * Workflow OS: versioned definitions (public.workflow_definitions + public.workflow_steps) with per-step automation class,
--     owner role, approvals (waits_for), timers and terminal outcomes.
--   * Runtime OS: the existing outbox + worker (claims, leases, retries, dead letters, heartbeats) executes event steps.
--   * Flow orchestration: business tables and the outbox emit workflow *signals* through triggers; signals are matched to
--     steps and recorded as step runs on workflow instances (correlation + causation ids, idempotent per causation).
-- Signals come only from real state changes made by the application's RPCs and the worker; nothing here performs business
-- actions. Existing verified function bodies are not modified.

create table public.workflow_definitions (
  code text not null check (code ~ '^WF[0-9]{2}$'),
  version int not null default 1 check (version >= 1),
  name text not null,
  purpose text not null,
  aggregate_kind text not null check (aggregate_kind in ('order','route','prospect','courier','organization','schedule','exception',
                                                         'day','payout','agent_run','readiness_item','notification','none')),
  sla_minutes int not null check (sla_minutes > 0),           -- no progress for this long while open => "stuck"
  entry_points text[] not null default '{}',
  status text not null default 'active' check (status in ('active','retired')),
  created_at timestamptz not null default now(),
  primary key (code, version)
);
create unique index workflow_definitions_one_active on public.workflow_definitions(code) where status = 'active';

create table public.workflow_steps (
  definition_code text not null,
  definition_version int not null,
  seq int not null check (seq between 1 and 99),
  step_key text not null check (step_key ~ '^[a-z][a-z0-9_]*$'),
  name text not null,
  source text,                                                 -- null: not observable by the platform (see automation)
  match_value text,
  kind text not null check (kind in ('state','event','human','timer','compensation','external')),
  automation text not null check (automation in ('MANUAL','ASSISTED','PARTIALLY_AUTOMATED','AUTOMATED_LOCAL',
    'AUTOMATED_SIMULATED_PROVIDER','AUTOMATED_VERIFIED_STAGING','BLOCKED_EXTERNAL','NOT_IMPLEMENTED')),
  starts boolean not null default false,
  terminal_status text check (terminal_status in ('completed','cancelled','failed')),
  outcome text,
  waits_for text,                                              -- after this step the instance waits for this human action
  owner_role text,
  note text,
  advances boolean not null default true,                      -- false: a side effect (event fan-out, notification, feedback) that
                                                               -- is recorded but neither moves the current step nor clears a wait
  primary key (definition_code, definition_version, seq),
  unique (definition_code, definition_version, step_key),
  foreign key (definition_code, definition_version) references public.workflow_definitions(code, version) on delete cascade,
  check ((source is null) = (match_value is null)),
  check (source is not null or not starts)
);
create index workflow_steps_signal_idx on public.workflow_steps(source, match_value);

create table public.workflow_instances (
  id uuid primary key default gen_random_uuid(),
  definition_code text not null,
  definition_version int not null,
  aggregate_kind text not null,
  aggregate_id text not null,
  organization_id uuid references public.organizations(id) on delete cascade,
  correlation_id uuid,
  status text not null default 'running' check (status in ('running','waiting','completed','cancelled','failed')),
  current_step text, current_seq int not null default 0,
  waiting_for text,
  terminal_status text check (terminal_status in ('completed','cancelled','failed')),
  outcome text,
  started_at timestamptz not null default now(),
  last_progress_at timestamptz not null default now(),
  completed_at timestamptz,
  foreign key (definition_code, definition_version) references public.workflow_definitions(code, version)
);
create index workflow_instances_def_idx on public.workflow_instances(definition_code, definition_version, aggregate_id, started_at desc);
create index workflow_instances_org_idx on public.workflow_instances(organization_id);
create index workflow_instances_open_idx on public.workflow_instances(status, last_progress_at) where status in ('running','waiting','failed');

create table public.workflow_step_runs (
  id bigint generated always as identity primary key,
  instance_id uuid not null references public.workflow_instances(id) on delete cascade,
  step_key text not null,
  seq int not null,
  kind text not null,
  status text not null check (status in ('recorded','emitted','consumed','retrying','dead_lettered')),
  causation_id text not null,                                  -- the row/event that caused this step (idempotency key)
  correlation_id uuid,
  attempts int not null default 0,
  last_error text,
  detail jsonb not null default '{}',
  recorded_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (instance_id, step_key, causation_id)
);
create index workflow_step_runs_causation_idx on public.workflow_step_runs(causation_id);

alter table public.workflow_definitions enable row level security;
alter table public.workflow_steps enable row level security;
alter table public.workflow_instances enable row level security;
alter table public.workflow_step_runs enable row level security;
create policy workflow_definitions_read on public.workflow_definitions for select to authenticated using (true);
create policy workflow_steps_read on public.workflow_steps for select to authenticated using (true);
create policy workflow_instances_platform_read on public.workflow_instances for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy workflow_instances_org_read on public.workflow_instances for select to authenticated
  using (organization_id is not null and app_private.has_org_role(organization_id, array['owner','admin','dispatcher']));
create policy workflow_step_runs_read on public.workflow_step_runs for select to authenticated
  using (exists (select 1 from public.workflow_instances i where i.id = workflow_step_runs.instance_id));
revoke all on public.workflow_definitions, public.workflow_steps, public.workflow_instances, public.workflow_step_runs from anon, authenticated;
grant select on public.workflow_definitions, public.workflow_steps, public.workflow_instances, public.workflow_step_runs to authenticated;
-- no client writes: instances and step runs are written only by the signal engine below

-- Derive an instance's status from its stored facts and step runs (single source of truth for the state machine).
create or replace function app_private.wf_recompute(p_instance uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare i public.workflow_instances; v_dead boolean; v_outstanding boolean; v_term record;
begin
  select * into i from public.workflow_instances where id = p_instance for update;
  if not found then return; end if;
  select bool_or(r.status = 'dead_lettered'), bool_or(r.status in ('emitted','retrying','dead_lettered')) into v_dead, v_outstanding
    from public.workflow_step_runs r where r.instance_id = p_instance;
  if i.terminal_status is null and not coalesce(v_outstanding, false) then
    -- a terminal *event* step completes the instance once the worker has consumed it and nothing else is outstanding
    select s.terminal_status, s.outcome into v_term
      from public.workflow_step_runs r join public.workflow_steps s
        on s.definition_code = i.definition_code and s.definition_version = i.definition_version and s.step_key = r.step_key
     where r.instance_id = p_instance and r.status = 'consumed' and s.kind = 'event' and s.terminal_status is not null
     order by r.updated_at desc limit 1;
    if found and i.waiting_for is null then
      i.terminal_status := v_term.terminal_status; i.outcome := coalesce(i.outcome, v_term.outcome);
      update public.workflow_instances set terminal_status = i.terminal_status, outcome = i.outcome, completed_at = now() where id = p_instance;
    end if;
  end if;
  update public.workflow_instances set status = case
      when coalesce(v_dead, false) then 'failed'
      when i.terminal_status is not null then i.terminal_status
      when i.waiting_for is not null then 'waiting'
      else 'running' end
   where id = p_instance;
end; $$;

-- The flow orchestrator: match a signal to active workflow steps and record progress. Idempotent per causation id.
create or replace function app_private.wf_signal(p_source text, p_value text, p_aggregate text, p_org uuid, p_correlation uuid,
                                                 p_causation text, p_detail jsonb default '{}') returns void
language plpgsql security definer set search_path = '' as $$
declare s record; v_id uuid; v_open boolean;
begin
  if p_aggregate is null or p_value is null then return; end if;
  for s in select st.* from public.workflow_steps st
             join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version and d.status = 'active'
            where st.source = p_source and st.match_value = p_value order by st.definition_code, st.seq loop
    v_open := true;
    select id into v_id from public.workflow_instances
     where definition_code = s.definition_code and aggregate_id = p_aggregate and terminal_status is null
     order by started_at desc limit 1 for update;
    if not found then
      if s.starts then
        insert into public.workflow_instances (definition_code, definition_version, aggregate_kind, aggregate_id, organization_id, correlation_id)
        select s.definition_code, s.definition_version, d.aggregate_kind, p_aggregate, p_org, p_correlation
          from public.workflow_definitions d where d.code = s.definition_code and d.version = s.definition_version
        returning id into v_id;
      else
        -- a late step (after completion) is still recorded on the latest instance, without reopening it
        select id into v_id from public.workflow_instances
         where definition_code = s.definition_code and aggregate_id = p_aggregate order by started_at desc limit 1;
        if not found then continue; end if;
        v_open := false;
      end if;
    end if;
    insert into public.workflow_step_runs (instance_id, step_key, seq, kind, status, causation_id, correlation_id, detail)
    values (v_id, s.step_key, s.seq, s.kind, case when s.kind = 'event' then 'emitted' else 'recorded' end, p_causation, p_correlation, coalesce(p_detail, '{}'))
    on conflict (instance_id, step_key, causation_id) do nothing;
    if not found then continue; end if;                         -- replayed signal: no second effect
    if v_open and s.advances then
      update public.workflow_instances set
          current_step = s.step_key, current_seq = greatest(current_seq, s.seq), last_progress_at = now(),
          organization_id = coalesce(organization_id, p_org), correlation_id = coalesce(correlation_id, p_correlation),
          waiting_for = s.waits_for,                              -- a new step clears (or sets) the human wait
          terminal_status = case when s.terminal_status is not null and s.kind <> 'event' then s.terminal_status end,
          outcome = case when s.terminal_status is not null and s.kind <> 'event' then s.outcome else outcome end,
          completed_at = case when s.terminal_status is not null and s.kind <> 'event' then now() end
       where id = v_id;
    elsif v_open then
      update public.workflow_instances set last_progress_at = now(), organization_id = coalesce(organization_id, p_org) where id = v_id;
    end if;
    perform app_private.wf_recompute(v_id);
  end loop;
end; $$;
revoke all on function app_private.wf_signal(text, text, text, uuid, uuid, text, jsonb), app_private.wf_recompute(uuid) from public;

-- causation id for a state change made by a table trigger: one per row, change and transaction
create or replace function app_private.wf_cause(p_table text, p_key text, p_what text) returns text
language sql stable set search_path = '' as $$ select p_table || ':' || p_key || ':' || p_what || ':' || txid_current()::text $$;

------------------------------------------------------------------------------------------------------------------------
-- Signals from the Runtime OS: event emission and consumption by the worker
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.wf_outbox_inserted() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.wf_signal('event', new.topic, new.aggregate_id, new.organization_id, new.correlation_id, 'outbox:' || new.id,
                                jsonb_build_object('topic', new.topic));
  return null;
end; $$;
create trigger outbox_workflow_signal after insert on app_private.outbox for each row execute function app_private.wf_outbox_inserted();

create or replace function app_private.wf_outbox_progressed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_inst uuid; v_status text;
begin
  v_status := case when new.status = 'done' then 'consumed' when new.status = 'dead' then 'dead_lettered'
                   when new.status = 'pending' and (old.status = 'dead' or new.attempts > 0) then 'retrying' end;
  if v_status is null then return null; end if;
  for v_inst in update public.workflow_step_runs set status = v_status, attempts = new.attempts, last_error = new.last_error, updated_at = now()
                 where causation_id = 'outbox:' || new.id and status <> v_status returning instance_id loop
    perform app_private.wf_recompute(v_inst);
  end loop;
  return null;
end; $$;
create trigger outbox_workflow_progress after update of status, attempts on app_private.outbox
  for each row when (old.status is distinct from new.status or old.attempts is distinct from new.attempts)
  execute function app_private.wf_outbox_progressed();

------------------------------------------------------------------------------------------------------------------------
-- Signals from business state changes (made by the application's RPCs)
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.wf_order_event() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_prospect uuid; v_schedule uuid;
begin
  perform app_private.wf_signal('order', new.to_status, new.order_id::text, new.organization_id, new.correlation_id,
                                'order_events:' || new.id, jsonb_build_object('from', new.from_status, 'event', new.event, 'source', new.source));
  if new.event = 'created' then
    select p.id into v_prospect from public.merchant_prospects p where p.converted_organization_id = new.organization_id order by p.created_at desc limit 1;
    if v_prospect is not null and not exists (select 1 from public.delivery_orders o where o.organization_id = new.organization_id and o.id <> new.order_id) then
      perform app_private.wf_signal('merchant', 'first_order', v_prospect::text, new.organization_id, new.correlation_id, 'order_events:' || new.id, '{}');
    end if;
    select o.recurring_schedule_id into v_schedule from public.delivery_orders o where o.id = new.order_id;
    if v_schedule is not null then
      perform app_private.wf_signal('recurring', 'order_generated', v_schedule::text, new.organization_id, new.correlation_id, 'order_events:' || new.id,
                                    jsonb_build_object('order', new.order_id));
    end if;
  end if;
  return null;
end; $$;
create trigger order_events_workflow after insert on public.order_events for each row execute function app_private.wf_order_event();

create or replace function app_private.wf_order_child() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_org uuid;
begin
  case tg_table_name
    when 'custody_events' then
      perform app_private.wf_signal('custody', new.kind, new.order_id::text, null, null, 'custody:' || new.id, '{}');
    when 'courier_sync_receipts' then
      perform app_private.wf_signal('offline', 'synced', new.order_id::text, null, null, 'sync:' || new.courier_user_id || ':' || new.client_event_id,
                                    jsonb_build_object('to', new.to_status, 'captured_at', new.captured_at));
    when 'delivery_feedback' then
      perform app_private.wf_signal('feedback', 'submitted', new.order_id::text, new.organization_id, null, 'feedback:' || new.id,
                                    jsonb_build_object('rating', new.rating));
    when 'order_recoveries' then
      perform app_private.wf_signal('recovery', new.action, new.order_id::text, new.organization_id, null, 'recovery:' || new.id, '{}');
    when 'return_assessments' then
      perform app_private.wf_signal('return', new.status, new.order_id::text, new.organization_id, null,
                                    app_private.wf_cause('return_assessments', new.id::text, new.status), jsonb_build_object('decision', new.decision));
    when 'notifications' then
      if new.order_id is not null then
        perform app_private.wf_signal('order_notification', new.status, new.order_id::text, new.organization_id, null, 'notification:' || new.id,
                                      jsonb_build_object('template', new.template, 'channel', new.channel));
      end if;
    when 'payment_state_events' then
      select i.order_id, i.organization_id into v_order, v_org from public.payment_intents i where i.id = new.intent_id;
      perform app_private.wf_signal('payment', new.to_state, v_order::text, v_org, null, 'payment_state:' || new.id, '{}');
  end case;
  return null;
end; $$;
create trigger custody_events_workflow after insert on public.custody_events for each row execute function app_private.wf_order_child();
create trigger courier_sync_receipts_workflow after insert on public.courier_sync_receipts for each row execute function app_private.wf_order_child();
create trigger delivery_feedback_workflow after insert on public.delivery_feedback for each row execute function app_private.wf_order_child();
create trigger order_recoveries_workflow after insert on public.order_recoveries for each row execute function app_private.wf_order_child();
create trigger return_assessments_workflow after insert or update of status on public.return_assessments for each row execute function app_private.wf_order_child();
create trigger notifications_workflow after insert on public.notifications for each row execute function app_private.wf_order_child();
create trigger payment_state_events_workflow after insert on public.payment_state_events for each row execute function app_private.wf_order_child();

create or replace function app_private.wf_route() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_fleet uuid;
begin
  if tg_op = 'INSERT' or old.status is distinct from new.status then
    perform app_private.wf_signal('route', new.status, new.id::text, null, null, app_private.wf_cause('routes', new.id::text, 'status:' || new.status), '{}');
  end if;
  if new.economic_status is not null and (tg_op = 'INSERT' or old.economic_status is distinct from new.economic_status) then
    perform app_private.wf_signal('route_economics', new.economic_status, new.id::text, null, null,
                                  app_private.wf_cause('routes', new.id::text, 'economics:' || new.economic_status), coalesce(new.economic_detail, '{}'));
  end if;
  if tg_op = 'UPDATE' and old.courier_user_id is not null and new.courier_user_id is null then
    perform app_private.wf_signal('route', 'courier_released', new.id::text, null, null, app_private.wf_cause('routes', new.id::text, 'released'),
                                  jsonb_build_object('courier', old.courier_user_id));
  elsif tg_op = 'UPDATE' and old.courier_user_id is not null and new.courier_user_id is not null and old.courier_user_id <> new.courier_user_id then
    perform app_private.wf_signal('route', 'reassigned', new.id::text, null, null, app_private.wf_cause('routes', new.id::text, 'reassigned'),
                                  jsonb_build_object('from', old.courier_user_id, 'to', new.courier_user_id));
  end if;
  if new.courier_user_id is not null and (tg_op = 'INSERT' or old.courier_user_id is distinct from new.courier_user_id) then
    select cp.organization_id into v_fleet from public.courier_profiles cp join public.organizations o on o.id = cp.organization_id
     where cp.user_id = new.courier_user_id and o.kind = 'fleet';
    if v_fleet is not null then
      perform app_private.wf_signal('fleet', 'assignment', v_fleet::text, v_fleet, null, app_private.wf_cause('routes', new.id::text, 'fleet'),
                                    jsonb_build_object('route', new.id));
    end if;
  end if;
  return null;
end; $$;
create trigger routes_workflow after insert or update of status, economic_status, courier_user_id on public.routes
  for each row execute function app_private.wf_route();

create or replace function app_private.wf_route_child() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'route_offers' then
    if tg_op = 'INSERT' then
      perform app_private.wf_signal('offer', new.status, new.route_id::text, null, null, 'offer:' || new.id || ':' || new.status, jsonb_build_object('offer', new.id));
      perform app_private.wf_signal('courier', 'first_offer', new.courier_user_id::text, null, null, 'offer:' || new.id, jsonb_build_object('route', new.route_id));
    elsif old.status is distinct from new.status then
      perform app_private.wf_signal('offer', new.status, new.route_id::text, null, null, 'offer:' || new.id || ':' || new.status,
                                    jsonb_build_object('offer', new.id, 'reason', new.reject_reason));
    end if;
  else  -- capacity_reservations
    perform app_private.wf_signal('route', 'reserved', new.route_id::text, null, null, 'reservation:' || new.id, '{}');
  end if;
  return null;
end; $$;
create trigger route_offers_workflow after insert or update of status on public.route_offers for each row execute function app_private.wf_route_child();
create trigger capacity_reservations_workflow after insert on public.capacity_reservations for each row execute function app_private.wf_route_child();

create or replace function app_private.wf_exception() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform app_private.wf_signal('exception', 'open', new.id::text, new.organization_id, null, 'exception:' || new.id || ':open',
                                  jsonb_build_object('kind', new.kind, 'severity', new.severity));
    if new.route_id is not null then
      perform app_private.wf_signal('route_exception', 'open', new.route_id::text, new.organization_id, null, 'exception:' || new.id, jsonb_build_object('kind', new.kind));
    end if;
    if new.order_id is not null and new.kind = 'dispute' then
      perform app_private.wf_signal('order_exception', 'dispute', new.order_id::text, new.organization_id, null, 'exception:' || new.id, '{}');
    end if;
    return null;
  end if;
  if old.status is distinct from new.status then
    perform app_private.wf_signal('exception', new.status, new.id::text, new.organization_id, null,
                                  app_private.wf_cause('exceptions', new.id::text, new.status), jsonb_build_object('root_cause', new.root_cause));
  end if;
  if new.owner_user_id is not null and old.owner_user_id is distinct from new.owner_user_id then
    perform app_private.wf_signal('exception', 'owned', new.id::text, new.organization_id, null, app_private.wf_cause('exceptions', new.id::text, 'owned'), '{}');
  end if;
  if old.severity is distinct from new.severity then
    perform app_private.wf_signal('exception', 'severity_changed', new.id::text, new.organization_id, null,
                                  app_private.wf_cause('exceptions', new.id::text, 'severity:' || new.severity), jsonb_build_object('severity', new.severity));
  end if;
  return null;
end; $$;
create trigger exceptions_workflow after insert or update of status, owner_user_id, severity on public.exceptions
  for each row execute function app_private.wf_exception();

create or replace function app_private.wf_merchant() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_p uuid;
begin
  case tg_table_name
    when 'merchant_prospects' then
      if tg_op = 'INSERT' or old.stage is distinct from new.stage then
        perform app_private.wf_signal('prospect', new.stage, new.id::text, null, null, app_private.wf_cause('merchant_prospects', new.id::text, new.stage), '{}');
      end if;
      if new.converted_organization_id is not null and (tg_op = 'INSERT' or old.converted_organization_id is distinct from new.converted_organization_id) then
        perform app_private.wf_signal('prospect', 'organization_linked', new.id::text, new.converted_organization_id, null,
                                      app_private.wf_cause('merchant_prospects', new.id::text, 'org'), jsonb_build_object('organization', new.converted_organization_id));
      end if;
    when 'organizations' then
      if tg_op = 'INSERT' then
        if new.kind = 'fleet' then
          perform app_private.wf_signal('organization', 'fleet_created', new.id::text, new.id, null, 'organizations:' || new.id, '{}');
        end if;
      elsif old.verification_status is distinct from new.verification_status then
        for v_p in select id from public.merchant_prospects where converted_organization_id = new.id loop
          perform app_private.wf_signal('organization', 'verification_' || new.verification_status, v_p::text, new.id, null,
                                        app_private.wf_cause('organizations', new.id::text, new.verification_status), '{}');
        end loop;
        perform app_private.wf_signal('fleet', 'verification_' || new.verification_status, new.id::text, new.id, null,
                                      app_private.wf_cause('organizations', new.id::text, new.verification_status), '{}');
      end if;
    when 'merchant_agreements' then
      for v_p in select id from public.merchant_prospects where converted_organization_id = new.organization_id loop
        perform app_private.wf_signal('agreement', new.status, v_p::text, new.organization_id, null,
                                      app_private.wf_cause('merchant_agreements', new.id::text, new.status), jsonb_build_object('version', new.version));
      end loop;
    when 'organization_memberships' then
      if new.role in ('owner','admin') and new.status = 'active'
         and exists (select 1 from public.organizations o where o.id = new.organization_id and o.kind = 'fleet') then
        perform app_private.wf_signal('fleet', 'administrator', new.organization_id::text, new.organization_id, null,
                                      app_private.wf_cause('organization_memberships', new.organization_id || ':' || new.user_id, new.role), '{}');
      end if;
    when 'recurring_schedules' then
      if tg_op = 'INSERT' then
        perform app_private.wf_signal('recurring', 'schedule_created', new.id::text, new.organization_id, null, 'recurring_schedules:' || new.id, '{}');
      elsif old.active and not new.active then
        perform app_private.wf_signal('recurring', 'paused', new.id::text, new.organization_id, null, app_private.wf_cause('recurring_schedules', new.id::text, 'paused'), '{}');
      end if;
  end case;
  return null;
end; $$;
create trigger merchant_prospects_workflow after insert or update of stage, converted_organization_id on public.merchant_prospects
  for each row execute function app_private.wf_merchant();
create trigger organizations_workflow after insert or update of verification_status on public.organizations for each row execute function app_private.wf_merchant();
create trigger merchant_agreements_workflow after insert or update of status on public.merchant_agreements for each row execute function app_private.wf_merchant();
create trigger organization_memberships_workflow after insert or update of role, status on public.organization_memberships
  for each row execute function app_private.wf_merchant();
create trigger recurring_schedules_workflow after insert or update of active on public.recurring_schedules for each row execute function app_private.wf_merchant();

create or replace function app_private.wf_courier() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_fleet uuid; v_user uuid;
begin
  v_user := coalesce(to_jsonb(new) ->> 'courier_user_id', to_jsonb(new) ->> 'user_id')::uuid;   -- column differs by table
  case tg_table_name
    when 'courier_profiles' then
      select o.id into v_fleet from public.organizations o where o.id = new.organization_id and o.kind = 'fleet';
      if tg_op = 'INSERT' then
        perform app_private.wf_signal('courier', 'applied', v_user::text, null, null, 'courier_profiles:' || v_user, '{}');
        if new.vehicle_type is not null then
          perform app_private.wf_signal('courier', 'vehicle', v_user::text, null, null, 'courier_profiles:' || v_user || ':vehicle', jsonb_build_object('vehicle', new.vehicle_type));
        end if;
        if v_fleet is not null then
          perform app_private.wf_signal('fleet', 'driver', v_fleet::text, v_fleet, null, 'courier_profiles:' || v_user, jsonb_build_object('driver', v_user));
        end if;
      else
        if old.status is distinct from new.status then
          perform app_private.wf_signal('courier', new.status, v_user::text, null, null, app_private.wf_cause('courier_profiles', v_user::text, new.status), '{}');
          if v_fleet is not null and new.status = 'active' then
            perform app_private.wf_signal('fleet', 'driver_active', v_fleet::text, v_fleet, null, app_private.wf_cause('courier_profiles', v_user::text, 'fleet_active'), '{}');
          end if;
        end if;
        if old.document_status is distinct from new.document_status then
          perform app_private.wf_signal('courier', 'documents_' || new.document_status, v_user::text, null, null,
                                        app_private.wf_cause('courier_profiles', v_user::text, 'doc:' || new.document_status), '{}');
        end if;
        if old.insurance_status is distinct from new.insurance_status then
          perform app_private.wf_signal('courier', 'insurance_' || new.insurance_status, v_user::text, null, null,
                                        app_private.wf_cause('courier_profiles', v_user::text, 'ins:' || new.insurance_status), '{}');
        end if;
      end if;
    when 'screening_checks' then
      perform app_private.wf_signal('screening', new.status, v_user::text, null, null, app_private.wf_cause('screening_checks', new.id::text, new.status),
                                    jsonb_build_object('provider', new.provider));
    when 'courier_availability' then
      perform app_private.wf_signal('courier', 'availability', v_user::text, null, null, 'courier_availability:' || new.id, '{}');
      select cp.organization_id into v_fleet from public.courier_profiles cp join public.organizations o on o.id = cp.organization_id
       where cp.user_id = v_user and o.kind = 'fleet';
      if v_fleet is not null then
        perform app_private.wf_signal('fleet', 'availability', v_fleet::text, v_fleet, null, 'courier_availability:' || new.id, '{}');
      end if;
    when 'identity_events' then
      perform app_private.wf_signal('identity', new.event, v_user::text, null, null, 'identity_events:' || new.id, '{}');
  end case;
  return null;
end; $$;
create trigger courier_profiles_workflow after insert or update of status, document_status, insurance_status on public.courier_profiles
  for each row execute function app_private.wf_courier();
create trigger screening_checks_workflow after insert or update of status on public.screening_checks for each row execute function app_private.wf_courier();
create trigger courier_availability_workflow after insert on public.courier_availability for each row execute function app_private.wf_courier();
create trigger identity_events_workflow after insert on public.identity_events for each row execute function app_private.wf_courier();

create or replace function app_private.wf_finance_platform() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_p uuid;
begin
  case tg_table_name
    when 'payout_instructions' then
      perform app_private.wf_signal('payout', new.status, new.id::text, null, null, 'payout_instructions:' || new.id, jsonb_build_object('amount_cents', new.amount_cents));
    when 'payout_state_events' then
      perform app_private.wf_signal('payout', new.to_state, new.payout_id::text, null, null, 'payout_state:' || new.id, jsonb_build_object('reason', new.reason));
    when 'settlement_batches' then
      for v_p in select id from public.payout_instructions where settlement_batch_id = new.id loop
        perform app_private.wf_signal('payout', 'batch_' || new.status, v_p::text, null, null,
                                      app_private.wf_cause('settlement_batches', new.id::text, new.status), jsonb_build_object('batch', new.id));
      end loop;
    when 'agent_runs' then
      perform app_private.wf_signal('agent', new.status, new.id::text, new.organization_id, null, 'agent_runs:' || new.id,
                                    jsonb_build_object('agent', new.agent_code, 'action', new.action, 'event_type', new.event_type));
    when 'agent_run_reviews' then
      perform app_private.wf_signal('agent_review', new.decision, new.run_id::text, null, null, 'agent_run_reviews:' || new.id, '{}');
    when 'readiness_items' then
      if old.evidence is distinct from new.evidence or old.evidence_ref is distinct from new.evidence_ref then
        perform app_private.wf_signal('readiness', 'evidence', new.code, null, null, app_private.wf_cause('readiness_items', new.code, 'evidence'), '{}');
      end if;
      if new.verified_by is not null and old.verified_by is distinct from new.verified_by then
        perform app_private.wf_signal('readiness', 'verified', new.code, null, null, app_private.wf_cause('readiness_items', new.code, 'verified'), '{}');
      end if;
      if old.status is distinct from new.status then
        perform app_private.wf_signal('readiness', new.status, new.code, null, null, app_private.wf_cause('readiness_items', new.code, new.status), '{}');
      end if;
    when 'notification_deliveries' then
      perform app_private.wf_signal('delivery', new.outcome, new.notification_id::text, null, null, 'notification_deliveries:' || new.id,
                                    jsonb_build_object('attempt', new.attempt));
    when 'operating_day_closes' then
      perform app_private.wf_signal('day', 'closed', new.day::text, app_private.platform_org_id(), null, 'operating_day_closes:' || new.day,
                                    jsonb_build_object('reconciled', new.reconciled));
  end case;
  return null;
end; $$;
create trigger payout_instructions_workflow after insert on public.payout_instructions for each row execute function app_private.wf_finance_platform();
create trigger payout_state_events_workflow after insert on public.payout_state_events for each row execute function app_private.wf_finance_platform();
create trigger settlement_batches_workflow after update of status on public.settlement_batches
  for each row when (old.status is distinct from new.status) execute function app_private.wf_finance_platform();
create trigger agent_runs_workflow after insert on public.agent_runs for each row execute function app_private.wf_finance_platform();
create trigger agent_run_reviews_workflow after insert on public.agent_run_reviews for each row execute function app_private.wf_finance_platform();
create trigger readiness_items_workflow after update on public.readiness_items for each row execute function app_private.wf_finance_platform();
create trigger notification_deliveries_workflow after insert on public.notification_deliveries for each row execute function app_private.wf_finance_platform();
create trigger operating_day_closes_workflow after insert on public.operating_day_closes for each row execute function app_private.wf_finance_platform();

------------------------------------------------------------------------------------------------------------------------
-- Monitoring and intervention
------------------------------------------------------------------------------------------------------------------------
create view public.workflow_monitor with (security_invoker = true) as
select i.id, i.definition_code, i.definition_version, d.name workflow, i.aggregate_kind, i.aggregate_id, i.organization_id, i.correlation_id,
       case when i.status in ('running','waiting') and i.last_progress_at < now() - make_interval(mins => d.sla_minutes) then 'stuck' else i.status end display_status,
       i.status, i.current_step, i.outcome, i.started_at, i.last_progress_at, i.completed_at,
       extract(epoch from coalesce(i.completed_at, now()) - i.started_at)::bigint duration_seconds,
       coalesce(r.retries, 0) retry_attempts, coalesce(r.outstanding, 0) outstanding_events, coalesce(r.dead, 0) dead_letters, coalesce(r.steps, 0) steps_recorded,
       case when coalesce(r.dead, 0) > 0 then 'Requeue the dead-lettered event after fixing its cause'
            when i.waiting_for is not null then i.waiting_for
            when i.terminal_status is not null then null
            else (select s.name from public.workflow_steps s where s.definition_code = i.definition_code and s.definition_version = i.definition_version
                    and s.seq > i.current_seq and s.source is not null order by s.seq limit 1) end next_action,
       case when coalesce(r.dead, 0) > 0 then 'hq'
            when i.terminal_status is not null then null
            else coalesce((select s.owner_role from public.workflow_steps s where s.definition_code = i.definition_code and s.definition_version = i.definition_version
                    and s.step_key = i.current_step), 'ops') end owner_role,
       i.waiting_for is not null blocked_on_approval
  from public.workflow_instances i
  join public.workflow_definitions d on d.code = i.definition_code and d.version = i.definition_version
  left join lateral (select sum(greatest(x.attempts - 1, 0))::int retries, count(*) filter (where x.status in ('emitted','retrying','dead_lettered'))::int outstanding,
                            count(*) filter (where x.status = 'dead_lettered')::int dead, count(*)::int steps
                       from public.workflow_step_runs x where x.instance_id = i.id) r on true;
revoke all on public.workflow_monitor from anon, authenticated;
grant select on public.workflow_monitor to authenticated;

-- Intervention: requeue an instance's dead-lettered events through the existing dead-letter control (owner/admin, aal2, audited).
create or replace function public.workflow_requeue(p_instance uuid, p_reason text) returns int
language plpgsql security definer set search_path = '' as $$
declare v_id bigint; n int := 0;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'owner or admin only');   -- same as requeue_dead_letter
  for v_id in select substr(causation_id, 8)::bigint from public.workflow_step_runs
               where instance_id = p_instance and status = 'dead_lettered' and causation_id like 'outbox:%' loop
    perform public.requeue_dead_letter(v_id, p_reason);
    n := n + 1;
  end loop;
  return n;
end; $$;
revoke all on function public.workflow_requeue(uuid, text) from public, anon;
grant execute on function public.workflow_requeue(uuid, text) to authenticated;

-- B65 gap closed (WF01/WF05 "Organization" step): there was no application path to create a merchant or fleet organization.
-- HQ owner/admin (aal2) creates it and an owner invitation; the token is returned to HQ to deliver (capture-only, no outreach).
create or replace function public.create_partner_organization(p_name text, p_kind text, p_owner_email text, p_prospect uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''); v_inv uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_kind in ('merchant','fleet','enterprise'), 'organization kind must be merchant, fleet or enterprise', '22023');
  perform app_private.require(length(trim(coalesce(p_name, ''))) between 2 and 120, 'organization name required', '22023');
  perform app_private.require(coalesce(p_owner_email, '') ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'owner email required', '22023');
  if p_prospect is not null then
    perform app_private.require(exists (select 1 from public.merchant_prospects where id = p_prospect and stage not in ('won','lost')
                                        and converted_organization_id is null), 'prospect is not open for conversion', '22023');
  end if;
  insert into public.organizations (name, kind) values (trim(p_name), p_kind) returning id into v_org;
  insert into public.invitations (organization_id, email, role, token_hash, invited_by, expires_at)
  values (v_org, lower(trim(p_owner_email)), 'owner', encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), (select auth.uid()), now() + interval '7 days')
  returning id into v_inv;
  if p_prospect is not null then
    update public.merchant_prospects set converted_organization_id = v_org, updated_at = now() where id = p_prospect;
  end if;
  perform app_private.audit(v_org, 'organization.created', 'organization', v_org::text, null,
                            jsonb_build_object('name', trim(p_name), 'kind', p_kind, 'prospect', p_prospect));
  perform app_private.audit(v_org, 'invitation.created', 'invitation', v_inv::text, null, jsonb_build_object('email', lower(trim(p_owner_email)), 'role', 'owner'));
  perform app_private.emit('invitation.created', v_org, v_inv::text, jsonb_build_object('email', lower(trim(p_owner_email)), 'role', 'owner'));
  return jsonb_build_object('organization_id', v_org, 'invitation_token', v_token);
end; $$;
revoke all on function public.create_partner_organization(text, text, text, uuid) from public, anon;
grant execute on function public.create_partner_organization(text, text, text, uuid) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- Definitions WF01–WF25 (version 1). Step arrays: [key, name, source, value, kind, automation, flags, owner, waits_for, outcome, note]
-- flags: S starts an instance; T terminal (completed); X terminal (cancelled); P passive side effect (event steps are passive
-- unless they wait for a person, start or end the workflow). A null source means the platform cannot observe the
-- step; its automation class says who performs it. Classification is honest: configuration is never reported as automation.
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.wf_define(p_code text, p_name text, p_purpose text, p_kind text, p_sla int, p_entry text[], p_steps jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare s jsonb; n int := 0;
begin
  insert into public.workflow_definitions (code, version, name, purpose, aggregate_kind, sla_minutes, entry_points) values (p_code, 1, p_name, p_purpose, p_kind, p_sla, p_entry);
  for s in select * from jsonb_array_elements(p_steps) loop
    n := n + 1;
    insert into public.workflow_steps (definition_code, definition_version, seq, step_key, name, source, match_value, kind, automation,
                                       starts, terminal_status, owner_role, waits_for, outcome, note, advances)
    values (p_code, 1, n, s->>0, s->>1, s->>2, s->>3, s->>4, s->>5, coalesce(s->>6, '') like '%S%',
            case when coalesce(s->>6, '') like '%T%' then 'completed' when coalesce(s->>6, '') like '%X%' then 'cancelled' end,
            s->>7, s->>8, s->>9, s->>10,
            -- event fan-out and side effects are passive unless they wait for a person, start or end the workflow
            not (coalesce(s->>6, '') like '%P%' or (s->>4 = 'event' and s->>8 is null and coalesce(s->>6, '') !~ '[STX]')));
  end loop;
end; $$;
revoke all on function app_private.wf_define(text, text, text, text, int, text[], jsonb) from public;

select app_private.wf_define('WF01', 'Merchant onboarding', 'Interest to first order', 'prospect', 10080,
  array['submit_merchant_interest','create_prospect','advance_prospect','create_partner_organization','accept_invitation','set_organization_verification','set_merchant_agreement','create_order'], $j$[
  ["interest","Interest received","prospect","lead","state","AUTOMATED_LOCAL","S","ops"],
  ["nexus_followup","NEXUS follow-up proposal","event","prospect.created","event","AUTOMATED_LOCAL",null,"ops",null,null,"landing-page leads only"],
  ["contacted","Contacted","prospect","contacted","state","ASSISTED",null,"ops",null,null,"outreach is human; no automated messages"],
  ["qualification","Qualification","prospect","qualified","state","ASSISTED",null,"ops"],
  ["commercial_review","Commercial review (pilot offered)","prospect","pilot_offered","state","ASSISTED",null,"hq"],
  ["organization","Organization created and linked","prospect","organization_linked","state","ASSISTED",null,"ops"],
  ["identity","Organization identity verified","organization","verification_verified","state","ASSISTED",null,"ops"],
  ["locations","Pickup locations captured",null,null,"human","MANUAL",null,"merchant",null,null,"addresses are entered per order; no location registry"],
  ["pricing","Merchant agreement active","agreement","active","state","ASSISTED",null,"hq"],
  ["activation","Prospect won","prospect","won","state","ASSISTED",null,"hq"],
  ["first_order","First order","merchant","first_order","state","AUTOMATED_LOCAL","T","merchant",null,"onboarded"],
  ["lost","Prospect lost","prospect","lost","state","ASSISTED","X","ops",null,"lost"]]$j$);

select app_private.wf_define('WF02', 'Customer delivery', 'Booking to settlement and feedback for one order', 'order', 1440,
  array['create_order','create_customer_order','record_quote','transition_order','planTerritory','accept_offer','record_custody_event','settle_order','submit_delivery_feedback'], $j$[
  ["coverage","Coverage check",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"enforced inside booking (check_service_availability)"],
  ["booking","Booking","order","draft","state","ASSISTED","S","merchant"],
  ["quote","Quote","order","quoted","state","AUTOMATED_LOCAL",null,"system"],
  ["payment","Payment authorization (simulated)","payment","AUTHORIZED","external","AUTOMATED_SIMULATED_PROVIDER",null,"system",null,null,"B2C only; no live capture"],
  ["confirmed","Confirmed","order","confirmed","state","ASSISTED",null,"merchant"],
  ["ready","Released for pickup","order","ready_for_pickup","state","ASSISTED",null,"merchant"],
  ["planning","Planned on a route","order","planned","state","AUTOMATED_LOCAL",null,"ops"],
  ["dispatch","Courier assigned","order","assigned","state","ASSISTED",null,"courier"],
  ["pickup","Picked up","order","picked_up","state","ASSISTED",null,"courier"],
  ["evidence","Delivery evidence","custody","delivery_photo","state","ASSISTED",null,"courier"],
  ["delivery","Delivered","order","delivered","state","ASSISTED",null,"courier"],
  ["notification","Status notification captured","order_notification","captured","state","AUTOMATED_LOCAL","P","system",null,null,"capture only; external channels disabled"],
  ["revenue","Revenue recognized (settlement pending)","order","settlement_pending","state","ASSISTED",null,"finance"],
  ["settlement","Settled in a settlement batch","order","settled","state","ASSISTED","T","finance",null,"delivered_and_settled"],
  ["feedback","Feedback received","feedback","submitted","state","ASSISTED","P","customer"],
  ["negative_feedback","Negative feedback routed to operations","event","feedback.negative","event","AUTOMATED_LOCAL",null,"ops"],
  ["failed","Delivery failed","order","failed","state","ASSISTED",null,"ops","Operations selects a recovery (WF12)"],
  ["cancelled","Cancelled","order","cancelled","state","ASSISTED","X","merchant",null,"cancelled"]]$j$);

select app_private.wf_define('WF03', 'Recurring merchant delivery', 'Recurrence rule to generated orders and statement', 'schedule', 10080,
  array['upsert_recurring_schedule','generate_recurring_orders','merchant_statement'], $j$[
  ["contract","Applicable contract",null,null,"state","ASSISTED",null,"hq",null,null,"active merchant agreement is applied at quote time"],
  ["recurrence_rule","Recurrence rule created","recurring","schedule_created","state","ASSISTED","S","merchant"],
  ["order_generation","Orders generated","recurring","order_generated","state","PARTIALLY_AUTOMATED",null,"ops",null,null,"generation is idempotent but started by an ops action, not a timer"],
  ["consolidation","Consolidation",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"planning consolidates generated orders (tracked per order in WF02/WF06)"],
  ["assignment","Assignment",null,null,"state","ASSISTED",null,null,null,null,"tracked per order in WF07"],
  ["fulfillment","Fulfillment",null,null,"state","ASSISTED",null,null,null,null,"tracked per order in WF02"],
  ["statement","Statement",null,null,"state","ASSISTED",null,"merchant",null,null,"merchant_statement is computed on request; not persisted"],
  ["paused","Schedule paused","recurring","paused","state","ASSISTED","X","merchant",null,"paused"]]$j$);

select app_private.wf_define('WF04', 'Courier onboarding', 'Application to first offer', 'courier', 20160,
  array['upsert_my_courier_profile','record_identity_event','set_courier_verification','request_screening','record_screening_result','set_courier_status','set_my_availability','create_route_offer'], $j$[
  ["application","Application","courier","applied","state","ASSISTED","S","courier"],
  ["identity","Second factor enrolled","identity","mfa_enrolled","state","ASSISTED",null,"courier"],
  ["vehicle","Vehicle declared","courier","vehicle","state","ASSISTED",null,"courier"],
  ["documents","Documents verified","courier","documents_verified","state","ASSISTED",null,"ops"],
  ["insurance","Insurance verified","courier","insurance_verified","state","ASSISTED",null,"ops"],
  ["screening_requested","Screening requested (simulated)","screening","REQUESTED","external","AUTOMATED_SIMULATED_PROVIDER",null,"ops",null,null,"no real background check is performed"],
  ["screening_clear","Screening clear (simulated)","screening","SIMULATED_CLEAR","external","AUTOMATED_SIMULATED_PROVIDER",null,"ops"],
  ["screening_consider","Screening needs review (simulated)","screening","SIMULATED_CONSIDER","external","AUTOMATED_SIMULATED_PROVIDER",null,"ops","Operations adjudicates the screening result"],
  ["eligibility","Activated","courier","active","state","ASSISTED",null,"ops"],
  ["availability","Availability published","courier","availability","state","ASSISTED",null,"courier"],
  ["first_offer","First offer","courier","first_offer","state","AUTOMATED_LOCAL","T","ops",null,"offered"],
  ["suspended","Suspended","courier","suspended","state","ASSISTED",null,"ops","Reinstatement review"]]$j$);

select app_private.wf_define('WF05', 'Fleet onboarding', 'Fleet organization to first assignment', 'organization', 20160,
  array['create_partner_organization','accept_invitation','create_invitation','upsert_my_courier_profile','set_courier_status','set_my_availability','accept_offer'], $j$[
  ["organization","Fleet organization","organization","fleet_created","state","ASSISTED","S","hq"],
  ["administrator","Fleet administrator","fleet","administrator","state","ASSISTED",null,"fleet"],
  ["verification","Fleet verified","fleet","verification_verified","state","ASSISTED",null,"ops"],
  ["vehicles","Vehicles",null,null,"state","NOT_IMPLEMENTED",null,"fleet",null,null,"no fleet vehicle registry; vehicles are declared per driver profile"],
  ["drivers","Driver joined","fleet","driver","state","ASSISTED",null,"fleet"],
  ["eligibility","Driver activated","fleet","driver_active","state","ASSISTED",null,"ops"],
  ["capacity","Driver availability","fleet","availability","state","ASSISTED",null,"fleet"],
  ["assignment","First route assigned to a fleet driver","fleet","assignment","state","AUTOMATED_LOCAL","T","ops",null,"assigned"],
  ["statement","Fleet statement",null,null,"state","NOT_IMPLEMENTED",null,"finance",null,null,"payouts are per courier; no fleet statement yet"]]$j$);

select app_private.wf_define('WF06', 'Route creation', 'Ready demand to an economically approved route', 'route', 120,
  array['planTerritory','create_route_plan','revalidate_route_economics','cancel_route_plan'], $j$[
  ["demand","Ready demand",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"orders released for pickup (WF02)"],
  ["optimization","Clustering, constraints and route optimization","route","planned","state","AUTOMATED_LOCAL","S","ops"],
  ["compensation_validation","Compensation and contribution validated","route_economics","approved","state","AUTOMATED_LOCAL","T","ops",null,"approved"],
  ["deferred","Economics deferred","route_economics","deferred","state","AUTOMATED_LOCAL",null,"ops","Consolidate, re-plan or revalidate the route"],
  ["rejected","Economics rejected","route_economics","rejected","state","AUTOMATED_LOCAL",null,"ops","Consolidate, re-plan or cancel the route"],
  ["guardian_deferred","GUARDIAN policy review (deferred)","event","route.economics_deferred","event","AUTOMATED_LOCAL",null,"ops"],
  ["guardian_rejected","GUARDIAN policy review (rejected)","event","route.economics_rejected","event","AUTOMATED_LOCAL",null,"ops"],
  ["cancelled","Route cancelled","route","cancelled","state","ASSISTED","X","ops",null,"cancelled"]]$j$);

select app_private.wf_define('WF07', 'Dispatch', 'Eligible courier to assignment', 'route', 60,
  array['dispatchRoute','create_route_offer','accept_offer'], $j$[
  ["eligibility","Eligible courier ranking",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"rankRoute: hard filters, floors, explainable score"],
  ["offer","Offer created","offer","open","state","AUTOMATED_LOCAL","S","ops"],
  ["acceptance","Offer accepted","offer","accepted","state","ASSISTED",null,"courier"],
  ["reservation","Capacity reserved","route","reserved","state","AUTOMATED_LOCAL",null,"system"],
  ["assignment","Route assigned","route","assigned","state","AUTOMATED_LOCAL","T","system",null,"assigned"],
  ["pickup","Pickup",null,null,"state","ASSISTED",null,"courier",null,null,"tracked per order in WF09"],
  ["cancelled","Route cancelled","route","cancelled","state","ASSISTED","X","ops",null,"cancelled"]]$j$);

select app_private.wf_define('WF08', 'Offer rejection', 'Rejection or expiry to reassignment or escalation', 'route', 60,
  array['reject_offer','expire_offers (worker timer)','dispatchRoute','report_capacity_shortage'], $j$[
  ["rejection","Offer rejected","offer","rejected","state","ASSISTED","S","courier",null,null,"rejection carries no penalty"],
  ["expiry","Offer expired","offer","expired","timer","AUTOMATED_LOCAL","S","system"],
  ["relay_rejected","RELAY re-evaluates eligibility (rejection)","event","offer.rejected","event","AUTOMATED_LOCAL",null,"ops"],
  ["relay_expired","RELAY re-evaluates eligibility (expiry)","event","offer.expired","event","AUTOMATED_LOCAL",null,"ops"],
  ["release","Route released for re-offer","route","planned","state","AUTOMATED_LOCAL",null,"system"],
  ["reoffer","Re-offered","offer","open","state","ASSISTED",null,"ops"],
  ["reassignment","Reassigned","route","assigned","state","ASSISTED","T","courier",null,"reassigned"],
  ["exhausted","Capacity exhausted","event","capacity.shortage","event","AUTOMATED_LOCAL",null,"ops","Operations sources capacity (PULSE forecast attached)"],
  ["cancelled","Route cancelled","route","cancelled","state","ASSISTED","X","ops",null,"cancelled"]]$j$);

select app_private.wf_define('WF09', 'Pickup and custody', 'Arrival at pickup to in transit', 'order', 120,
  array['transition_order','record_custody_event'], $j$[
  ["arrival","Arrived at pickup","order","arrived_pickup","state","ASSISTED","S","courier"],
  ["verification","Package scanned","custody","pickup_scan","state","ASSISTED",null,"courier"],
  ["evidence","Pickup photo","custody","pickup_photo","state","ASSISTED",null,"courier"],
  ["custody_transfer","Custody transferred","order","picked_up","state","ASSISTED",null,"courier"],
  ["in_transit","In transit","order","in_transit","state","ASSISTED","T","courier",null,"in_transit"]]$j$);

select app_private.wf_define('WF10', 'Delivery completion', 'Arrival at drop-off to financial eligibility', 'order', 180,
  array['transition_order','record_custody_event','issue_delivery_pin','verify_delivery_pin','settle_order'], $j$[
  ["arrival","Arrived at drop-off","order","arrived_dropoff","state","ASSISTED","S","courier"],
  ["recipient_verification","Recipient PIN verified","custody","pin_verified","state","ASSISTED",null,"courier",null,null,"when a PIN was issued"],
  ["recipient_confirmed","Recipient confirmed","custody","recipient_confirmed","state","ASSISTED",null,"courier"],
  ["proof","Proof of delivery","custody","delivery_photo","state","ASSISTED",null,"courier"],
  ["completion","Delivered","order","delivered","state","ASSISTED",null,"courier"],
  ["financial_eligibility","Financially eligible (revenue recognized)","order","settlement_pending","state","ASSISTED","T","finance",null,"eligible"]]$j$);

select app_private.wf_define('WF11', 'Offline delivery', 'Offline capture to confirmed synchronization', 'order', 1440,
  array['apply_offline_transition (PWA outbox replay)'], $j$[
  ["offline_capture","Offline capture",null,null,"state","AUTOMATED_LOCAL",null,"courier",null,null,"client-side; verified by the B25 E2E offline spec"],
  ["local_queue","Durable local queue",null,null,"state","AUTOMATED_LOCAL",null,"courier",null,null,"IndexedDB outbox in the PWA"],
  ["synchronization","Synchronized","offline","synced","state","AUTOMATED_LOCAL","S,T","system",null,"synchronized"],
  ["conflict_resolution","Conflict resolution",null,null,"state","AUTOMATED_LOCAL",null,"system",null,null,"server state wins; stale transitions are refused and reported to the device"]]$j$);

select app_private.wf_define('WF12', 'Failed delivery', 'Failure to reschedule, return or resolution', 'order', 1440,
  array['report_delivery_failure','record_custody_event','assess_return','recover_failed_order','transition_order'], $j$[
  ["failure","Delivery failed","order","failed","state","ASSISTED","S","courier"],
  ["evidence","Failed-attempt evidence (precedes the failure report)","custody","failed_attempt_photo","state","ASSISTED","S","courier"],
  ["responsibility","Responsibility assessed","return","open","state","ASSISTED",null,"ops"],
  ["recovery_selected","Recovery selected","event","order.recovery","event","AUTOMATED_LOCAL",null,"ops"],
  ["rescheduled","Rescheduled","order","ready_for_pickup","state","ASSISTED","T","ops",null,"rescheduled"],
  ["return_required","Return required (WF13)","order","return_required","state","ASSISTED","T","ops",null,"returning"],
  ["cancelled","Cancelled","order","cancelled","state","ASSISTED","X","ops",null,"cancelled"]]$j$);

select app_private.wf_define('WF13', 'Return to merchant', 'Return authorization to merchant billing review', 'order', 2880,
  array['transition_order','assess_return','adjudicate_return','bill_return_assessment','settle_returned_order'], $j$[
  ["authorization","Return authorized","order","return_required","state","ASSISTED","S","ops"],
  ["assessment","Return assessed","return","open","state","ASSISTED",null,"ops"],
  ["assessed_event","Return assessment event","event","return.assessed","event","AUTOMATED_LOCAL",null,"ops"],
  ["custody_preservation","Custody preserved",null,null,"state","ASSISTED",null,"courier",null,null,"custody events continue on the same order"],
  ["handoff_record","Return hand-off recorded","custody","return_handoff","state","ASSISTED",null,"courier"],
  ["handoff","Handed back to merchant","order","returned","state","ASSISTED",null,"courier"],
  ["courier_compensation","Return travel compensated","order","settled","state","AUTOMATED_LOCAL",null,"finance"],
  ["billing_review","Merchant billing applied","return","billed","state","ASSISTED","T","finance",null,"billed"],
  ["no_charge","Closed without charge","return","closed","state","ASSISTED","T","finance",null,"closed_no_charge"]]$j$);

select app_private.wf_define('WF14', 'Courier interruption', 'Interruption to route recovery', 'route', 60,
  array['courier_release_route','open_exception','reassign_route','dispatchRoute','accept_offer'], $j$[
  ["interruption","Courier released the route","route","courier_released","state","ASSISTED","S","courier"],
  ["reassigned_directly","Route reassigned by operations","route","reassigned","state","ASSISTED","S","ops"],
  ["escalation","Operations exception opened","route_exception","open","state","ASSISTED",null,"ops"],
  ["replacement","Replacement offer","offer","open","state","ASSISTED",null,"ops"],
  ["custody_transfer","Authorized custody transfer",null,null,"human","MANUAL",null,"ops",null,null,"hand-off between couriers is not modelled as a custody event"],
  ["recovery","Route recovered","route","assigned","state","ASSISTED","T","courier",null,"recovered"]]$j$);

select app_private.wf_define('WF15', 'Order cancellation', 'Cancellation request to financial adjustment', 'order', 1440,
  array['transition_order (cancelled)','apply_payment_transition'], $j$[
  ["request","Cancelled (eligibility enforced by the transition guard)","order","cancelled","state","ASSISTED","S,T","merchant",null,"cancelled"],
  ["compensation_assessment","Courier compensation assessment",null,null,"state","NOT_IMPLEMENTED",null,"finance",null,null,"no cancellation fee or courier compensation policy yet"],
  ["capacity_release","Capacity released",null,null,"state","AUTOMATED_LOCAL",null,"system",null,null,"cancelled orders leave their route"],
  ["refund","Refund (simulated)","payment","REFUNDED","compensation","AUTOMATED_SIMULATED_PROVIDER",null,"finance"]]$j$);

select app_private.wf_define('WF16', 'Merchant billing', 'Completed deliveries to receivable and reconciliation', 'order', 10080,
  array['settle_order','merchant_statement','run_settlement_batch','reconcile_settlement_batch'], $j$[
  ["completed","Delivery completed","order","delivered","state","ASSISTED","S","courier"],
  ["contract","Applicable contract",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"agreement terms applied at quote"],
  ["charges","Revenue recognized and receivable posted","order","settlement_pending","state","ASSISTED","T","finance",null,"charged"],
  ["invoice","Invoice",null,null,"state","NOT_IMPLEMENTED",null,"finance",null,null,"statements are computed on request; no invoice document is issued"],
  ["reconciliation","Reconciliation",null,null,"state","AUTOMATED_LOCAL",null,"finance",null,null,"settlement batch reconciliation (WF17) and daily close (WF20)"]]$j$);

select app_private.wf_define('WF17', 'Courier settlement', 'Eligible work to reconciled simulated payout', 'payout', 10080,
  array['run_settlement_batch','create_payout_instruction','approve_payout','release_payout_hold','apply_payout_event','reconcile_settlement_batch'], $j$[
  ["eligible","Payout instruction created","payout","PENDING","state","AUTOMATED_LOCAL","S","finance"],
  ["eligible_checked","Eligible","payout","ELIGIBLE","state","AUTOMATED_LOCAL","S","finance"],
  ["hold","Held","payout","HELD","state","AUTOMATED_LOCAL",null,"finance","Finance reviews and releases the hold"],
  ["approval","Approved by finance","payout","APPROVED","human","ASSISTED",null,"finance",null,null,"never approved automatically"],
  ["submitted","Submitted (simulated)","payout","SUBMITTED","external","AUTOMATED_SIMULATED_PROVIDER",null,"system",null,null,"no real funds move"],
  ["paid","Paid (simulated)","payout","PAID","external","AUTOMATED_SIMULATED_PROVIDER",null,"system"],
  ["failed","Payout failed (simulated)","payout","FAILED","external","AUTOMATED_SIMULATED_PROVIDER",null,"finance","Finance investigates the failed payout"],
  ["reconciled","Reconciled","payout","RECONCILED","state","AUTOMATED_LOCAL","T","finance",null,"reconciled"],
  ["batch_reconciled","Batch reconciled","payout","batch_reconciled","state","AUTOMATED_LOCAL","T","finance",null,"reconciled"],
  ["batch_failed","Batch reconciliation failed","payout","batch_failed","state","AUTOMATED_LOCAL",null,"finance","Finance resolves the reconciliation difference (FINN case attached)"]]$j$);

select app_private.wf_define('WF18', 'Refund and dispute', 'Issue to closure', 'order', 4320,
  array['apply_payment_transition','open_exception (dispute)','resolve_dispute'], $j$[
  ["issue","Order disputed","order","disputed","state","ASSISTED","S","ops"],
  ["payment_disputed","Payment disputed (simulated)","payment","DISPUTED","external","AUTOMATED_SIMULATED_PROVIDER","S","system"],
  ["case","Dispute case opened","order_exception","dispute","state","AUTOMATED_LOCAL",null,"ops"],
  ["evidence_review","Evidence review",null,null,"human","ASSISTED",null,"ops",null,null,"custody evidence is shown to ops with access logging"],
  ["refund","Refund (simulated)","payment","REFUNDED","compensation","AUTOMATED_SIMULATED_PROVIDER",null,"finance"],
  ["notification","Notification captured","order_notification","captured","state","AUTOMATED_LOCAL","P","system"],
  ["closure","Closed by adjudication","order","closed","state","ASSISTED","T","ops",null,"adjudicated"]]$j$);

select app_private.wf_define('WF19', 'Exception escalation', 'Exception to resolution and root cause', 'exception', 240,
  array['open_exception','report_delivery_failure','acknowledge_exception','resolve_exception','detect_late_deliveries'], $j$[
  ["exception","Exception opened","exception","open","state","ASSISTED","S","ops"],
  ["severity","Severity assigned",null,null,"state","AUTOMATED_LOCAL",null,"system",null,null,"severity defaults by kind at open"],
  ["clara_draft","CLARA support draft","event","exception.opened","event","AUTOMATED_LOCAL",null,"ops"],
  ["owner","Owner assigned","exception","owned","state","ASSISTED",null,"ops"],
  ["acknowledged","Acknowledged","exception","acknowledged","state","ASSISTED",null,"ops"],
  ["sla_escalation","SLA timer escalated","event","exception.escalated","timer","AUTOMATED_LOCAL",null,"ops","Escalated: the owner must act now"],
  ["severity_changed","Severity changed","exception","severity_changed","state","AUTOMATED_LOCAL",null,"ops"],
  ["resolution","Resolved with root cause","exception","resolved","state","ASSISTED","T","ops",null,"resolved"],
  ["closed","Closed","exception","closed","state","ASSISTED","T","ops",null,"closed"]]$j$);

select app_private.wf_define('WF20', 'Founder daily close', 'Completed operations to founder briefing', 'day', 120,
  array['close_operating_day'], $j$[
  ["close","Day closed (outbox, ledger and KPI aggregation)","day","closed","state","ASSISTED","S","ops",null,null,"started by operations; no scheduled close yet"],
  ["briefing","SAGE founder briefing","event","operations.day_closed","event","AUTOMATED_LOCAL","T","hq",null,"briefed"],
  ["difference","FINN reconciliation case","event","finance.reconciliation_difference","event","AUTOMATED_LOCAL",null,"finance","Finance resolves the reconciliation difference"],
  ["capacity_release","Capacity release",null,null,"state","NOT_IMPLEMENTED",null,"ops",null,null,"availability windows simply lapse"]]$j$);

select app_private.wf_define('WF21', 'Agent governance', 'Business event to governed recommendation and human approval', 'agent_run', 1440,
  array['worker agent handlers (B64)','review_agent_run','set_agent_enabled'], $j$[
  ["recommendation","Recommendation within policy","agent","proposed","state","AUTOMATED_LOCAL","S,T","hq",null,"recommended"],
  ["escalated","Escalated for human approval","agent","escalated","state","AUTOMATED_LOCAL","S","hq","A human reviews the agent recommendation"],
  ["escalation_event","Escalation event","event","agent.escalated","event","AUTOMATED_LOCAL",null,"hq"],
  ["denied","Denied by policy","agent","denied","state","AUTOMATED_LOCAL","S,T","hq",null,"denied"],
  ["killed","Kill switch engaged","agent","killed","state","AUTOMATED_LOCAL","S,T","hq",null,"killed"],
  ["failed","Agent run failed","agent","failed","state","AUTOMATED_LOCAL","S","hq","Review the failed agent run"],
  ["approved","Approved by a human","agent_review","accepted","human","ASSISTED","T","hq",null,"approved"],
  ["rejected","Rejected by a human","agent_review","rejected","human","ASSISTED","T","hq",null,"rejected"],
  ["authorized_command","Authorized command",null,null,"human","MANUAL",null,"hq",null,null,"approved recommendations are executed by a person through the governed RPC"],
  ["outcome_feedback","Outcome feedback",null,null,"state","NOT_IMPLEMENTED",null,"hq"]]$j$);

select app_private.wf_define('WF22', 'Document expiration', 'Expiry to restriction and reinstatement', 'courier', 43200,
  array['set_courier_verification','set_courier_status','courier_candidates (dispatch-time restriction)'], $j$[
  ["threshold","Expiration threshold timer",null,null,"timer","NOT_IMPLEMENTED",null,"system",null,null,"no expiry reminder timer yet"],
  ["renewal_intent","Renewal notification intent",null,null,"state","NOT_IMPLEMENTED",null,"system"],
  ["documents_expired","Documents expired","courier","documents_expired","state","ASSISTED","S","ops","Courier renews documents; ops verifies"],
  ["insurance_expired","Insurance expired","courier","insurance_expired","state","ASSISTED","S","ops","Courier renews insurance; ops verifies"],
  ["restriction","Dispatch restriction",null,null,"state","AUTOMATED_LOCAL",null,"system",null,null,"expired eligibility excludes the courier from ranking and offers"],
  ["documents_reverified","Documents re-verified","courier","documents_verified","state","ASSISTED","T","ops",null,"reinstated"],
  ["insurance_reverified","Insurance re-verified","courier","insurance_verified","state","ASSISTED","T","ops",null,"reinstated"]]$j$);

select app_private.wf_define('WF23', 'Provider failure', 'Provider unavailable to recovery', 'notification', 60,
  array['worker deliverPending','record_notification_attempt'], $j$[
  ["unavailable","Provider attempt failed","delivery","failed","external","AUTOMATED_LOCAL","S","system"],
  ["deferred","Deferred (quiet hours)","delivery","deferred_quiet_hours","timer","AUTOMATED_LOCAL",null,"system"],
  ["hold","Held: external channel disabled","delivery","blocked_external_disabled","state","AUTOMATED_LOCAL","S,T","system",null,"held_unsafe","external providers are disabled; nothing is sent"],
  ["recovery","Delivered in app (approved fallback)","delivery","delivered_in_app","state","AUTOMATED_LOCAL","T","system",null,"recovered"],
  ["reconciliation","Provider reconciliation",null,null,"state","BLOCKED_EXTERNAL",null,"ops",null,null,"no provider account exists"]]$j$);

select app_private.wf_define('WF24', 'Business continuity', 'Founder unavailable to controlled operation', 'none', 1440,
  array[]::text[], $j$[
  ["founder_unavailable","Founder unavailable",null,null,"human","NOT_IMPLEMENTED",null,"hq"],
  ["backup_notification","Backup operator notification intent",null,null,"state","NOT_IMPLEMENTED",null,"hq"],
  ["handover","Authorized handover",null,null,"human","BLOCKED_EXTERNAL",null,"hq",null,null,"no backup operator is staffed"],
  ["pending_review","Pending work review",null,null,"human","MANUAL",null,"ops",null,null,"the workflow monitor lists open, waiting, failed and stuck work"],
  ["unstaffed_controls","Unstaffed-operation controls",null,null,"state","PARTIALLY_AUTOMATED",null,"system",null,null,"live dispatch, payments and outreach stay disabled; alerts still evaluate"]]$j$);

select app_private.wf_define('WF25', 'Commercial readiness', 'Evidence to independent approval', 'readiness_item', 10080,
  array['record_readiness_evidence','set_readiness_status','record_gate_decision'], $j$[
  ["evidence","Evidence submitted","readiness","evidence","state","ASSISTED","S","hq"],
  ["verification","Verified by a reviewer","readiness","verified","human","ASSISTED",null,"hq"],
  ["pass","Requirement passed","readiness","PASS","human","ASSISTED","T","hq",null,"pass"],
  ["fail","Requirement failed","readiness","FAIL","human","ASSISTED",null,"hq","Corrective action, then new evidence"],
  ["blocked","Requirement blocked","readiness","BLOCKED","human","ASSISTED",null,"hq","External dependency must be resolved"],
  ["release_assessment","Release assessment",null,null,"human","ASSISTED",null,"hq",null,null,"gate-level decision (record_gate_decision)"],
  ["independent_approval","Independent approval",null,null,"human","MANUAL",null,"hq",null,null,"never automatic; requires a reviewer other than the implementer"]]$j$);
