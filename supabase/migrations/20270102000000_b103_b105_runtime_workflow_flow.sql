-- B103 runtime, B104 workflow tracking, B105 acting on an approved suggestion. Additive; no existing row is rewritten.
--  B103: events of one record are handled in the order they happened; timers report failures; a worker outage leaves a record.
--  B104: a tracking error never fails the business change it tracks (queued and replayed in order); an open workflow finishes on
--        the steps of its own version.
--  B105: a person can carry out a dispatch or planning suggestion; who decided, what ran and what happened is recorded once.

-- ------------------------------------------------------------------ B103: order within a record
create index outbox_unfinished_by_record_idx on app_private.outbox (aggregate_id, topic, id) where status in ('pending','processing');

-- An event waits while an earlier event of the same record and topic is being handled or is waiting for its retry. A dead letter
-- does not hold up its successors. Claims take turns (they are short), so two workers cannot split a record between them.
create or replace function app_private.outbox_claim(p_limit int default 20, p_worker text default null) returns setof app_private.outbox
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('relaygrid.outbox_claim'));
  perform app_private.outbox_reclaim_stale();
  return query
  with due as (
    select o.id from app_private.outbox o
     where o.status = 'pending' and o.next_attempt_at <= now()
       and not exists (select 1 from app_private.outbox e where e.aggregate_id = o.aggregate_id and e.topic = o.topic and e.id < o.id
                         and (e.status = 'processing' or (e.status = 'pending' and e.next_attempt_at > now())))
     order by o.id limit p_limit for update skip locked
  ), claimed as (
    update app_private.outbox o set status = 'processing', attempts = o.attempts + 1, claimed_at = now(),
      claimed_by = left(p_worker, 120), lease_epoch = o.lease_epoch + 1
    from due where o.id = due.id
    returning o.*
  )
  select * from claimed order by id;
end; $$;

-- Give back claimed events whose predecessor just failed; the attempt is refunded because none was made.
create function app_private.outbox_defer(p_ids bigint[], p_worker text) returns int
language sql security definer set search_path = '' as $$
  with upd as (
    update app_private.outbox set status = 'pending', attempts = greatest(0, attempts - 1), claimed_at = null, claimed_by = null
     where id = any(p_ids) and status = 'processing' and claimed_by is not distinct from left(p_worker, 120) returning 1)
  select count(*)::int from upd;
$$;
revoke all on function app_private.outbox_defer(bigint[], text) from public, anon, authenticated;
grant execute on function app_private.outbox_defer(bigint[], text) to service_role;

-- ------------------------------------------------------------------ B103: timers that report, outages that leave a record
create table app_private.worker_timers (
  timer text not null check (length(timer) between 1 and 80),
  worker_id text not null,
  last_ok_at timestamptz,
  last_failed_at timestamptz,
  failing_since timestamptz,
  consecutive_failures int not null default 0,
  last_error text,
  primary key (timer, worker_id)
);
create table app_private.worker_outages (
  id bigint generated always as identity primary key,
  started_at timestamptz not null unique,
  ended_at timestamptz not null,
  worker_id text not null,
  check (ended_at > started_at)
);
alter table app_private.worker_timers enable row level security;
alter table app_private.worker_outages enable row level security;

-- p = [{"timer": "expire_offers", "error": null | "text"}]. A timer that stays healthy is written at most once a minute.
create function public.record_worker_timers(p_worker text, p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  insert into app_private.worker_timers as t (timer, worker_id, last_ok_at, last_failed_at, failing_since, consecutive_failures, last_error)
  select x->>'timer', left(p_worker, 120), case when x->>'error' is null then now() end, case when x->>'error' is not null then now() end,
         case when x->>'error' is not null then now() end, case when x->>'error' is null then 0 else 1 end, left(x->>'error', 500)
    from jsonb_array_elements(p) x
  on conflict (timer, worker_id) do update set
    last_ok_at = coalesce(excluded.last_ok_at, t.last_ok_at), last_failed_at = coalesce(excluded.last_failed_at, t.last_failed_at),
    failing_since = case when excluded.last_error is null then null else coalesce(t.failing_since, now()) end,
    consecutive_failures = case when excluded.last_error is null then 0 else t.consecutive_failures + 1 end,
    last_error = coalesce(excluded.last_error, t.last_error)
  where excluded.last_error is not null or t.consecutive_failures > 0 or t.last_ok_at is null or t.last_ok_at < now() - interval '1 minute';
  delete from app_private.worker_timers where greatest(last_ok_at, last_failed_at) < now() - interval '7 days';
end; $$;
revoke all on function public.record_worker_timers(text, jsonb) from public, anon, authenticated;
grant execute on function public.record_worker_timers(text, jsonb) to service_role;

-- The first heartbeat after a silence longer than the stale threshold records the outage that just ended.
create or replace function public.worker_heartbeat(p_worker text, p_processed int, p_failed int, p_version text default null, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
declare v_last timestamptz;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  select max(last_beat_at) into v_last from app_private.worker_heartbeats;
  if v_last < now() - make_interval(secs => coalesce((app_private.setting('alert_thresholds')->>'worker_stale_seconds')::int, 120)) then
    insert into app_private.worker_outages (started_at, ended_at, worker_id) values (v_last, now(), p_worker) on conflict (started_at) do nothing;
  end if;
  insert into app_private.worker_heartbeats as w (worker_id, processed, failed, version, detail)
  values (p_worker, greatest(p_processed, 0), greatest(p_failed, 0), p_version, coalesce(p_detail, '{}'))
  on conflict (worker_id) do update set last_beat_at = now(), processed = w.processed + greatest(p_processed, 0),
    failed = w.failed + greatest(p_failed, 0), version = coalesce(excluded.version, w.version), detail = excluded.detail;
end; $$;

-- Failing = at least three times in a row, for a minute or more, and still seen in the last hour (a stopped worker's row is not).
create function app_private.failing_timers() returns table (timer text, since timestamptz, failures int, last_error text)
language sql stable security definer set search_path = '' as $$
  select t.timer, min(t.failing_since), max(t.consecutive_failures), (array_agg(t.last_error order by t.last_failed_at desc))[1]
    from app_private.worker_timers t
   where t.consecutive_failures >= 3 and t.failing_since <= now() - interval '1 minute' and t.last_failed_at > now() - interval '1 hour'
   group by t.timer;
$$;
revoke all on function app_private.failing_timers() from public, anon, authenticated;

-- ------------------------------------------------------------------ B104: tracking never fails the business change
create table app_private.workflow_signal_queue (
  id bigint generated always as identity primary key,
  source text not null, value text not null, aggregate_id text not null,
  organization_id uuid, correlation_id uuid, causation_id text not null, detail jsonb not null default '{}',
  reason text not null check (reason in ('failed','waiting')),      -- waiting: an earlier signal of the same record failed
  error text, attempts int not null default 0, next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(), resolved_at timestamptz
);
create index workflow_signal_queue_open_idx on app_private.workflow_signal_queue (aggregate_id, id) where resolved_at is null;
alter table app_private.workflow_signal_queue enable row level security;

-- The engine (B65). Changed here: an open instance advances on the steps of ITS version; only new instances use the active one.
create function app_private.wf_signal_core(p_source text, p_value text, p_aggregate text, p_org uuid, p_correlation uuid, p_causation text, p_detail jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare s record; v_id uuid; v_version int; v_open boolean; v_old text[] := '{}';   -- definitions this signal already served on an older version
begin
  for s in select st.*, d.status = 'active' as is_active from public.workflow_steps st
             join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
            where st.source = p_source and st.match_value = p_value
              and (d.status = 'active' or exists (select 1 from public.workflow_instances i where i.definition_code = st.definition_code
                     and i.definition_version = st.definition_version and i.aggregate_id = p_aggregate and i.terminal_status is null))
            order by st.definition_code, st.definition_version, st.seq loop
    if s.is_active and s.definition_code = any(v_old) then continue; end if;
    v_open := true;
    select id, definition_version into v_id, v_version from public.workflow_instances
     where definition_code = s.definition_code and aggregate_id = p_aggregate and terminal_status is null
     order by started_at desc limit 1 for update;
    if found then
      if v_version <> s.definition_version then continue; end if;      -- another version's step
      if not s.is_active then v_old := array_append(v_old, s.definition_code); end if;
    elsif not s.is_active then
      continue;
    elsif s.starts then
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
revoke all on function app_private.wf_signal_core(text, text, text, uuid, uuid, text, jsonb) from public, anon, authenticated;

create or replace function app_private.wf_signal(p_source text, p_value text, p_aggregate text, p_org uuid, p_correlation uuid, p_causation text, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
declare v_error text;
begin
  if p_aggregate is null or p_value is null then return; end if;
  if not exists (select 1 from app_private.workflow_signal_queue where aggregate_id = p_aggregate and resolved_at is null) then
    begin
      perform app_private.wf_signal_core(p_source, p_value, p_aggregate, p_org, p_correlation, p_causation, p_detail);
      return;
    exception when others then v_error := left(sqlerrm, 500);
    end;
    raise warning 'workflow tracking queued for replay (% %): %', p_source, p_value, v_error;
  end if;
  insert into app_private.workflow_signal_queue (source, value, aggregate_id, organization_id, correlation_id, causation_id, detail, reason, error)
  values (p_source, p_value, p_aggregate, p_org, p_correlation, p_causation, coalesce(p_detail, '{}'),
          case when v_error is null then 'waiting' else 'failed' end, v_error);
end; $$;

-- Bring an event's step runs in line with its outbox row (gone = finished and pruned).
create function app_private.wf_sync_outbox(p_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare o app_private.outbox; v_inst uuid; v_status text;
begin
  select * into o from app_private.outbox where id = p_id;
  v_status := case when not found or o.status = 'done' then 'consumed' when o.status = 'dead' then 'dead_lettered'
                   when o.status = 'pending' and o.attempts > 0 then 'retrying' end;
  if v_status is null then return; end if;
  for v_inst in update public.workflow_step_runs set status = v_status, attempts = coalesce(o.attempts, attempts), last_error = o.last_error, updated_at = now()
                 where causation_id = 'outbox:' || p_id and status <> v_status returning instance_id loop
    perform app_private.wf_recompute(v_inst);
  end loop;
end; $$;
revoke all on function app_private.wf_sync_outbox(bigint) from public, anon, authenticated;

create or replace function app_private.wf_outbox_progressed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_inst uuid; v_status text;
begin
  v_status := case when new.status = 'done' then 'consumed' when new.status = 'dead' then 'dead_lettered'
                   when new.status = 'pending' and (old.status = 'dead' or new.attempts > 0) then 'retrying' end;
  if v_status is null then return null; end if;
  begin
    for v_inst in update public.workflow_step_runs set status = v_status, attempts = new.attempts, last_error = new.last_error, updated_at = now()
                   where causation_id = 'outbox:' || new.id and status <> v_status returning instance_id loop
      perform app_private.wf_recompute(v_inst);
    end loop;
  exception when others then
    insert into app_private.workflow_signal_queue (source, value, aggregate_id, causation_id, reason, error)
    values ('outbox_progress', new.status, coalesce(new.aggregate_id, 'outbox:' || new.id), 'outbox:' || new.id, 'failed', left(sqlerrm, 500));
  end;
  return null;
end; $$;

-- Worker timer: replay queued signals, oldest first per record; a record stops at its first failure and is tried again later.
create function public.replay_workflow_signals() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a record; s app_private.workflow_signal_queue; v_done int := 0; v_failed int := 0;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not pg_try_advisory_xact_lock(hashtext('relaygrid.workflow_replay')) then return jsonb_build_object('replayed', 0, 'failed', 0); end if;
  for a in select aggregate_id from (select distinct on (aggregate_id) aggregate_id, id, next_attempt_at from app_private.workflow_signal_queue
             where resolved_at is null order by aggregate_id, id) f where next_attempt_at <= now() order by id limit 100 loop
    for s in select * from app_private.workflow_signal_queue where aggregate_id = a.aggregate_id and resolved_at is null order by id loop
      begin
        if s.source <> 'outbox_progress' then
          perform app_private.wf_signal_core(s.source, s.value, s.aggregate_id, s.organization_id, s.correlation_id, s.causation_id, s.detail);
        end if;
        if s.causation_id ~ '^outbox:\d+$' then perform app_private.wf_sync_outbox(substr(s.causation_id, 8)::bigint); end if;
        update app_private.workflow_signal_queue set resolved_at = now(), attempts = attempts + 1 where id = s.id;
        v_done := v_done + 1;
      exception when others then
        update app_private.workflow_signal_queue set attempts = attempts + 1, reason = 'failed', error = left(sqlerrm, 500),
          next_attempt_at = now() + make_interval(secs => least(3600, (2 ^ least(attempts + 1, 10))::int * 5)) where id = s.id;
        v_failed := v_failed + 1;
        exit;
      end;
    end loop;
  end loop;
  delete from app_private.workflow_signal_queue where resolved_at < now() - interval '14 days';
  return jsonb_build_object('replayed', v_done, 'failed', v_failed);
end; $$;
revoke all on function public.replay_workflow_signals() from public, anon, authenticated;
grant execute on function public.replay_workflow_signals() to service_role;

-- ------------------------------------------------------------------ surfacing: interventions, alerts, one read for the Health page
alter function app_private.intervention_candidates() rename to intervention_candidates_b83;
create function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
  recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b83()
  union all
  select 'scheduler', 'timer', t.timer, 'high', format('Background job %s keeps failing', replace(t.timer, '_', ' ')),
         'This job has stopped doing its work; the rest of the system still runs', 'admin',
         'Read the error, fix the cause; it clears by itself once the job succeeds', 'manual:RUNBOOKS#background-jobs', array['owner','admin','dispatcher'], 120,
         jsonb_build_object('since', t.since, 'failures', t.failures, 'last_error', t.last_error)
    from app_private.failing_timers() t
  union all
  select 'worker', 'outage', o.id::text, case when o.ended_at - o.started_at >= interval '1 hour' then 'high' else 'medium' end,
         format('Background processing was down for %s', case when o.ended_at - o.started_at >= interval '1 hour'
                then round(extract(epoch from o.ended_at - o.started_at) / 3600, 1) || ' h' else ceil(extract(epoch from o.ended_at - o.started_at) / 60) || ' min' end),
         'Updates, offer expiry and scheduled work were late during that time', 'admin',
         'Check that late offers and deliveries were handled, then resolve with what caused it', 'manual:RUNBOOKS#background-jobs', array['owner','admin','dispatcher'], 1440,
         jsonb_build_object('started_at', o.started_at, 'ended_at', o.ended_at)
    from app_private.worker_outages o
   where o.ended_at > now() - interval '24 hours'
     and not exists (select 1 from public.interventions i where i.source = 'worker' and i.entity_kind = 'outage' and i.entity_id = o.id::text and i.status = 'resolved')
  union all
  select 'workflow', 'tracking', 'queue', 'medium', format('Workflow tracking is behind for %s record(s)', count(distinct q.aggregate_id)),
         'Deliveries are not affected; the Workflows page shows these records late', 'admin',
         'Read the error and fix the cause; queued steps are replayed by themselves', 'manual:RUNBOOKS#background-jobs', array['owner','admin'], 1440,
         jsonb_build_object('signals', count(*), 'oldest', min(q.created_at), 'last_error', (array_agg(q.error order by q.id desc) filter (where q.error is not null))[1])
    from app_private.workflow_signal_queue q where q.resolved_at is null having max(q.attempts) >= 3 or min(q.created_at) < now() - interval '10 minutes'
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b83() from public;

create function public.runtime_incidents() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  return jsonb_build_object(
    'timers', (select coalesce(jsonb_agg(to_jsonb(t) order by t.timer), '[]') from app_private.failing_timers() t),
    'jobs', (select count(distinct timer) from app_private.worker_timers),
    'outages', (select coalesce(jsonb_agg(jsonb_build_object('started_at', started_at, 'ended_at', ended_at) order by id desc), '[]')
                  from (select * from app_private.worker_outages order by id desc limit 10) o),
    'tracking', (select jsonb_build_object('signals', count(*), 'records', count(distinct aggregate_id),
                   'last_error', (array_agg(error order by id desc) filter (where error is not null))[1])
                  from app_private.workflow_signal_queue where resolved_at is null));
end; $$;
revoke all on function public.runtime_incidents() from public, anon;
grant execute on function public.runtime_incidents() to authenticated, service_role;

alter table public.ops_alerts drop constraint ops_alerts_rule_check;
alter table public.ops_alerts add constraint ops_alerts_rule_check check (rule in ('worker_missing','worker_stale','outbox_backlog','dead_letters','capacity_shortage',
  'route_economics','routing_unavailable','exceptions_overdue','payment_failures','payout_failures','notification_failures','evidence_missing','inference_budget',
  'timer_failing','worker_outage'));
CREATE OR REPLACE FUNCTION public.evaluate_alerts()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare s jsonb := app_private.health_snapshot(); th jsonb := coalesce(app_private.setting('alert_thresholds'), '{}');
  r record; v_raised int := 0; v_resolved int := 0; v_active text[] := '{}';
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  for r in
    select * from (values
      ('worker_missing', 'critical', jsonb_array_length(s->'workers') = 0, 'No worker has ever reported a heartbeat: outbox events are not being processed.'),
      ('worker_stale', 'critical', jsonb_array_length(s->'workers') > 0 and not exists (select 1 from jsonb_array_elements(s->'workers') w
          where (w->>'age_seconds')::int <= coalesce((th->>'worker_stale_seconds')::int, 120)), 'No worker heartbeat within the threshold.'),
      ('outbox_backlog', 'warning', (s#>>'{outbox,oldest_pending_seconds}')::int > coalesce((th->>'outbox_backlog_seconds')::int, 300), 'Outbox events are waiting longer than the threshold.'),
      ('dead_letters', 'warning', (s#>>'{outbox,dead}')::int > 0, 'Dead-lettered events need review.'),
      ('capacity_shortage', 'warning', (s#>>'{orders,ready_unplanned_stale}')::int > 0, 'Ready orders are waiting for a route beyond the threshold.'),
      ('route_economics', 'info', (s#>>'{routes,economic_rejected}')::int + (s#>>'{routes,economic_deferred}')::int > 0, 'Routes were deferred or rejected by the economic gate this week.'),
      ('routing_unavailable', 'warning', (s#>>'{routes,low_quality_unavailable}')::int > 0, 'Active routes have no routing estimate (provider unavailable).'),
      ('exceptions_overdue', 'warning', (s#>>'{exceptions,overdue}')::int > 0 or (s#>>'{exceptions,open_sev1_sev2}')::int > 0, 'Open high-severity or overdue exceptions.'),
      ('payment_failures', 'warning', (s#>>'{payments,failed}')::int + (s#>>'{payments,disputed}')::int > 0, 'Payments failed or are disputed (simulation).'),
      ('payout_failures', 'warning', (s#>>'{payouts,failed}')::int > 0, 'Courier payouts failed (simulation).'),
      ('notification_failures', 'info', (s#>>'{notifications,failed_24h}')::int > 0, 'Notification delivery attempts failed in the last 24 h.'),
      ('evidence_missing', 'critical', (s#>>'{evidence,missing_24h}')::int > 0, 'Evidence objects referenced in the database are missing from storage.'),
      ('timer_failing', 'critical', exists (select 1 from app_private.failing_timers()), 'A background job keeps failing (see System health).'),
      ('worker_outage', 'warning', exists (select 1 from app_private.worker_outages where ended_at > now() - interval '24 hours'), 'Background processing was down in the last 24 hours.'),
      ('inference_budget', 'warning', (s#>>'{inference,pct}')::numeric >= coalesce((th->>'inference_budget_pct')::numeric, 80), 'AI inference spend is near the monthly budget.')
    ) x(rule, severity, firing, summary)
  loop
    if r.firing then
      v_active := array_append(v_active, r.rule);
      update public.ops_alerts set last_seen_at = now(), detail = s where rule = r.rule and status <> 'resolved';
      if not found then
        insert into public.ops_alerts (rule, severity, summary, detail) values (r.rule, r.severity, r.summary, s);
        perform app_private.emit('ops.alert_raised', app_private.platform_org_id(), r.rule, jsonb_build_object('severity', r.severity, 'summary', r.summary));
        v_raised := v_raised + 1;
      end if;
    else
      update public.ops_alerts set status = 'resolved', resolved_at = now() where rule = r.rule and status <> 'resolved';
      if found then v_resolved := v_resolved + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('raised', v_raised, 'resolved', v_resolved, 'active', to_jsonb(v_active));
end; $function$;

-- ------------------------------------------------------------------ B105: carry out an approved suggestion
-- What a run is about comes from the event that caused it, never from the (possibly model-written) proposal.
alter table public.agent_runs add column subject_ref text;
create function app_private.agent_run_subject() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.subject_ref := null;
  if new.source_event ~ '^outbox:\d+$' then
    select aggregate_id into new.subject_ref from app_private.outbox where id = substr(new.source_event, 8)::bigint;
  end if;
  return new;
end; $$;
revoke all on function app_private.agent_run_subject() from public, anon, authenticated;
create trigger agent_runs_subject before insert on public.agent_runs for each row execute function app_private.agent_run_subject();

-- The signed-in person the server is acting for (app.actor_user_id): an active operations member, never "the system".
create function app_private.acting_operator() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v uuid := app_private.actor_id();
begin
  perform app_private.require(exists (select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
      join public.profiles p on p.id = m.user_id
     where o.kind = 'platform' and m.user_id = v and m.status = 'active' and m.role in ('owner','admin','dispatcher') and p.account_status = 'active'),
    'an operations member must carry this out');
  return v;
end; $$;
revoke all on function app_private.acting_operator() from public, anon, authenticated;

-- Step 1: lock the run, check it may be carried out, record the person's acceptance. Only dispatch and planning qualify: nothing
-- here can move money, change prices or message anyone. The caller then runs the normal service, which makes all its own checks.
create function public.begin_agent_execution(p_run uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := app_private.acting_operator(); r public.agent_runs; v_decision text;
begin
  select * into r from public.agent_runs where id = p_run for update;
  perform app_private.require(found and r.status in ('proposed','escalated') and r.subject_ref is not null
      and r.action in ('dispatch.recommend','route_plan.propose'), 'this suggestion cannot be carried out from here', '22023');
  perform app_private.require((select d.enabled from public.agent_definitions d where d.code = r.agent_code), 'this agent is switched off', '22023');
  perform app_private.require(not exists (select 1 from public.agent_run_outcomes o where o.run_id = p_run), 'this suggestion was already dealt with', '22023');
  select decision into v_decision from public.agent_run_reviews where run_id = p_run;
  perform app_private.require(coalesce(v_decision, 'accepted') = 'accepted', 'this suggestion was rejected', '22023');
  if v_decision is null then
    insert into public.agent_run_reviews (run_id, decision, reviewed_by) values (p_run, 'accepted', v_actor);
    perform app_private.audit(r.organization_id, 'agent.reviewed', 'agent_run', p_run::text, null, jsonb_build_object('decision', 'accepted'));
  end if;
  return jsonb_build_object('action', r.action, 'subject', r.subject_ref);
end; $$;
revoke all on function public.begin_agent_execution(uuid) from public, anon, authenticated;
grant execute on function public.begin_agent_execution(uuid) to service_role;

-- Step 2, same transaction: what ran and what came of it. One outcome per run; 'superseded' = nothing was left to do.
create function public.finish_agent_execution(p_run uuid, p_status text, p_action text, p_ref text, p_result jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := app_private.acting_operator(); r public.agent_runs;
begin
  perform app_private.require(p_status in ('succeeded','superseded'), 'unknown result', '22023');
  select * into r from public.agent_runs where id = p_run;
  perform app_private.require(found and exists (select 1 from public.agent_run_reviews v where v.run_id = p_run and v.decision = 'accepted'),
    'the suggestion was not accepted', '22023');
  insert into public.agent_run_outcomes (run_id, agent_code, policy_version, instruction_version, mode, recommendation, reason, confidence,
    decision, authorized_action, action_ref, result_status, actual_result, recorded_by)
  select p_run, r.agent_code, d.policy_version, r.instruction_version, r.mode, r.action, array_to_string(r.evidence, '; '), r.confidence,
         'accepted', p_action, left(p_ref, 120), p_status, coalesce(p_result, '{}'), v_actor
    from public.agent_definitions d where d.code = r.agent_code;
  if p_status = 'succeeded' then
    perform app_private.wf_signal('agent_outcome', 'executed', p_run::text, r.organization_id, null, 'agent_execution:' || p_run, jsonb_build_object('action', p_action));
  end if;
  perform app_private.audit(r.organization_id, 'agent.executed', 'agent_run', p_run::text, null,
    jsonb_build_object('result_status', p_status, 'authorized_action', p_action, 'action_ref', p_ref));
end; $$;
revoke all on function public.finish_agent_execution(uuid, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.finish_agent_execution(uuid, text, text, text, jsonb) to service_role;

select app_private.wf_redefine('WF21', 1440, array['worker agent handlers (B64)','review_agent_run','begin_agent_execution (B105)','record_agent_outcome','set_agent_enabled'], $j$[
  ["recommendation","Recommendation within policy","agent","proposed","state","AUTOMATED_LOCAL","S,T","hq",null,"recommended"],
  ["escalated","Escalated for human approval","agent","escalated","state","AUTOMATED_LOCAL","S","hq","A human reviews the agent recommendation"],
  ["escalation_event","Escalation event","event","agent.escalated","event","AUTOMATED_LOCAL",null,"hq"],
  ["denied","Denied by policy","agent","denied","state","AUTOMATED_LOCAL","S,T","hq",null,"denied"],
  ["killed","Kill switch engaged","agent","killed","state","AUTOMATED_LOCAL","S,T","hq",null,"killed"],
  ["failed","Agent run failed","agent","failed","state","AUTOMATED_LOCAL","S","hq","Review the failed agent run"],
  ["approved","Approved by a human","agent_review","accepted","human","ASSISTED","T","hq",null,"approved"],
  ["rejected","Rejected by a human","agent_review","rejected","human","ASSISTED","T","hq",null,"rejected"],
  ["authorized_command","Authorized command","agent_outcome","executed","human","ASSISTED","P","hq",null,null,"B105: a person carries out dispatch and planning suggestions from Operations; other kinds stay manual"],
  ["outcome_feedback","Outcome feedback (result, measured improvement, human feedback)","agent_outcome","recorded","human","ASSISTED","P","hq",null,null,"B79: record_agent_outcome; feeds agent_performance and the improvement evaluator"]]$j$,
  'B105: carrying out an approved dispatch or planning suggestion is recorded (was MANUAL)');
