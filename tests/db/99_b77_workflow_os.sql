-- B77: versioned redefinition, WF20 business-day scheduler (L23), finance settlement cadence (L33), WF20 capacity release.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';

-- ===== versioned definitions
-- (later batches may publish further versions, e.g. B80 WF16 v3; B77's guarantee is v2 published and v1 retired)
select t.ok((select array_agg(code order by code) = array['WF10','WF16','WF20'] from public.workflow_definitions where version = 2 and code in ('WF10','WF16','WF20'))
  and (select bool_and(version >= 2) from public.workflow_definitions where status = 'active' and code in ('WF10','WF16','WF20')),
  'B77: WF10, WF16 and WF20 are published as version 2 (or later)');
select t.ok((select count(*) = 3 from public.workflow_definitions where status = 'retired' and version = 1 and code in ('WF10','WF16','WF20')), 'B77: version 1 is retired, not deleted');
select t.ok((select count(*) = 1 from public.workflow_definitions where code = 'WF10' and status = 'active'), 'B77: one active version per workflow');
select t.ok((select count(*) = (select count(*) from public.workflow_definitions where version > 1 and code in ('WF10','WF16','WF20')) from public.audit_events where action = 'workflow.redefined' and entity_id in ('WF10','WF16','WF20')), 'B77: each redefinition is audited');
select t.ok((select terminal_status = 'completed' and source = 'event' and match_value = 'delivery.settlement_eligible' and automation = 'AUTOMATED_LOCAL'
              from public.workflow_steps where definition_code = 'WF10' and definition_version = 2 and step_key = 'settlement_eligible'),
  'B77/L33: WF10 ends at the durable settlement-eligible event');
select t.ok((select not exists (select 1 from public.workflow_steps where definition_code = 'WF10' and definition_version = 2 and match_value = 'settlement_pending')),
  'B77/L33: WF10 no longer waits for financial settlement');
select t.ok((select automation = 'AUTOMATED_LOCAL' from public.workflow_steps where definition_code = 'WF20' and definition_version = 2 and step_key = 'capacity_release'),
  'B77: WF20 capacity release is implemented');

-- ===== finance cadence (America/Chicago passes 12:00 and 18:00, grace 120 min)
select t.ok(app_private.settlement_due_at('2027-01-05 10:00 America/Chicago') = '2027-01-05 14:00 America/Chicago', 'B77: delivered 10:00 -> due 12:00 pass + 2 h');
select t.ok(app_private.settlement_due_at('2027-01-05 13:00 America/Chicago') = '2027-01-05 20:00 America/Chicago', 'B77: delivered 13:00 -> due 18:00 pass + 2 h');
select t.ok(app_private.settlement_due_at('2027-01-05 19:30 America/Chicago') = '2027-01-06 14:00 America/Chicago', 'B77: delivered after the last pass -> next day midday + 2 h');
select t.ok(app_private.settlement_due_at('2027-03-13 19:00 America/Chicago') = '2027-03-14 14:00 America/Chicago', 'B77: cadence keeps local wall-clock across the DST change');

-- ===== scheduler: service only, idempotent, DST-aware, catches up missed days
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.run_scheduled_day_close()$$, 'permission denied', 'B77: users cannot run the close scheduler');
select t.as_service();
select t.ok((select r->'closed' = '["2027-03-13"]'::jsonb from public.run_scheduled_day_close('2027-03-14 20:00 America/Chicago') r),
  'B77: before 21:00 local the scheduler closes the previous business day only');
select t.ok((select r->'closed' = '["2027-03-14"]'::jsonb from public.run_scheduled_day_close('2027-03-14 21:30 America/Chicago') r),
  'B77: after 21:00 local it closes today (spring-forward day)');
select t.ok((select r->'closed' = '[]'::jsonb from public.run_scheduled_day_close('2027-03-14 21:45 America/Chicago') r), 'B77: a repeat run closes nothing (idempotent)');
select t.ok((select (detail->>'window_hours')::numeric = 23 from public.scheduled_job_runs where job = 'wf20_day_close' and run_key = '2027-03-14'),
  'B77: the spring-forward business day is 23 hours long');
select t.ok((select r->'closed' = '["2027-03-15","2027-03-16","2027-03-17","2027-03-18"]'::jsonb from public.run_scheduled_day_close('2027-03-18 22:00 America/Chicago') r),
  'B77: missed days are caught up in order');
select t.ok((select jsonb_array_length(r->'closed') = 8 and r->'closed'->>7 = '2027-11-07' from public.run_scheduled_day_close('2027-11-07 21:05 America/Chicago') r),
  'B77: a long gap catches up only catch_up_days (7) back');
select t.ok((select (detail->>'window_hours')::numeric = 25 from public.scheduled_job_runs where job = 'wf20_day_close' and run_key = '2027-11-07'),
  'B77: the fall-back business day is 25 hours long');
select t.ok((select bool_and(source = 'scheduled') and count(*) = 14 from public.operating_day_closes), 'B77: scheduled closes are labelled scheduled');
select t.ok((select count(*) = 14 from app_private.outbox where topic = 'capacity.released'), 'B77: each closed day releases capacity once');
select t.ok((select count(*) = 14 from app_private.outbox where topic = 'operations.day_closed'), 'B77: each close emits operations.day_closed once');
select t.ok((select status = 'running' and current_step in ('close','briefing') and terminal_status is null from public.workflow_instances where definition_code = 'WF20' and aggregate_id = '2027-03-14'),
  'B77: the scheduled close starts WF20 (briefing follows when the worker consumes the event)');
select t.ok((select count(*) = 1 from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id
              where i.definition_code = 'WF20' and i.aggregate_id = '2027-03-14' and r.step_key = 'capacity_release'), 'B77: WF20 records the capacity release step');

-- disabled: nothing runs
reset role;
update app_private.settings set value = jsonb_set(value, '{enabled}', 'false') where key = 'day_close_schedule';
select t.as_service();
select t.ok((select r = '{"enabled": false}'::jsonb from public.run_scheduled_day_close('2027-11-08 22:00 America/Chicago') r), 'B77: a disabled scheduler does nothing');
reset role;
update app_private.settings set value = jsonb_set(jsonb_set(value, '{enabled}', 'true'), '{max_attempts}', '2') where key = 'day_close_schedule';

-- failures retry with backoff, then dead-letter into an intervention; a manual close clears it
create function t.fail_close() returns trigger language plpgsql as $$ begin raise exception 'simulated close failure'; end $$;
create trigger t_fail_close before insert on public.operating_day_closes for each row when (new.day = '2027-11-08') execute function t.fail_close();
select t.as_service();
select t.ok((select r->'failed'->0->>'day' = '2027-11-08' from public.run_scheduled_day_close('2027-11-08 21:10 America/Chicago') r), 'B77: a failing close is recorded, not raised');
select t.ok((select status = 'retrying' and attempts = 1 and last_error like '%simulated close failure%' from public.scheduled_job_runs where run_key = '2027-11-08'),
  'B77: the failure is retrying with its error');
select t.ok((select r->'skipped' = '["2027-11-08"]'::jsonb from public.run_scheduled_day_close('2027-11-08 21:11 America/Chicago') r), 'B77: no retry before the backoff');
select t.ok((select not exists (select 1 from public.operating_day_closes where day = '2027-11-08')), 'B77: the failed close left no partial row');
select public.run_scheduled_day_close('2027-11-08 21:20 America/Chicago');
select t.ok((select status = 'dead' and attempts = 2 from public.scheduled_job_runs where run_key = '2027-11-08'), 'B77: after max attempts the job is dead-lettered');
reset role;
select t.ok((select count(*) = 1 from app_private.intervention_candidates() where source = 'scheduler' and entity_id = 'wf20_day_close:2027-11-08'),
  'B77: a dead-lettered close becomes an intervention');
drop trigger t_fail_close on public.operating_day_closes;
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.close_operating_day('2027-11-08');
reset role;
select t.ok((select source = 'manual' from public.operating_day_closes where day = '2027-11-08'), 'B77: operations can still close the day');
select t.ok((select count(*) = 0 from app_private.intervention_candidates() where source = 'scheduler'), 'B77: the manual close clears the scheduler intervention');
select t.ok((select count(*) = 15 from app_private.outbox where topic = 'capacity.released'), 'B77: the manual close released capacity too');

-- the B68 candidates still flow through the wrapper
select t.ok((select count(*) >= 1 from app_private.intervention_candidates() where source = 'worker'), 'B77: existing intervention sources are unchanged');
