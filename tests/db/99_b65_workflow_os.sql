-- B65 Workflow OS: registry, signal engine, consumption tracking, dead-letter intervention, stuck detection, RLS.
\ir _helpers.sql
\ir _fixtures.sql

-- registry
select t.ok((select count(*) from public.workflow_definitions where status = 'active') = 25, 'B65: 25 active workflow definitions');
select t.ok((select array_agg(distinct code order by code) from public.workflow_definitions) = (select array_agg('WF' || lpad(n::text, 2, '0') order by n) from generate_series(1, 25) n),   -- B77: codes (versions add rows)
  'B65: the registry holds exactly WF01..WF25');
select t.ok(not exists (select 1 from public.workflow_definitions d where d.aggregate_kind <> 'none'
                          and not exists (select 1 from public.workflow_steps s where s.definition_code = d.code and s.starts)),
  'B65: every observable workflow has a starting step');
-- B83 changed this requirement: WF24 v1 (definition only) had no observable step; the active version is observed through the
-- continuity commands. Staffing is still not assumed (99_b83_continuity).
select t.ok(not exists (select 1 from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
                         where d.code = 'WF24' and d.version = 1 and st.source is not null)
  and exists (select 1 from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
               where d.code = 'WF24' and d.status = 'active' and st.source = 'continuity' and st.starts),
  'B65/B83: WF24 v1 had no observable step; the active WF24 starts from a recorded continuity signal');
select t.ok((select count(*) from public.workflow_steps) >= 150, 'B65: the step catalog is populated');

-- fixtures created a fleet organization and its owner: WF05 started from those rows
select t.ok((select current_step from public.workflow_instances where definition_code = 'WF05' and aggregate_id = '10000000-0000-0000-0000-00000000000f') = 'administrator',
  'B65: the fleet organization and its administrator advanced WF05');

-- WF01 from the landing page (anon) through ops qualification
select t.as_user(null);
select public.submit_merchant_interest('{"business_name":"Synthetic Tacos","contact_email":"wf01@example.test","consent_to_contact":true}');
select t.as_service();
create temp table p as select id from public.merchant_prospects where contact_email = 'wf01@example.test'; grant all on p to public;
select t.ok((select status = 'running' and current_step = 'interest' from public.workflow_instances where definition_code = 'WF01' and aggregate_id = (select id::text from p)),
  'B65: landing interest starts WF01; the NEXUS event step is passive (does not move the current step)');
select t.ok((select array_agg(r.step_key || ':' || r.status order by r.seq) from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id
              where i.definition_code = 'WF01' and i.aggregate_id = (select id::text from p)) = array['interest:recorded','nexus_followup:emitted','pipeline_interest:recorded'],
  'B65: the state step is recorded and the event step awaits the worker (B67: the passive pipeline step is recorded too)');
select t.ok((select outstanding_events = 1 from public.workflow_monitor where definition_code = 'WF01' and aggregate_id = (select id::text from p)),
  'B65: the monitor shows one outstanding event');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.advance_prospect((select id from p), 'contacted', 'called');
select public.advance_prospect((select id from p), 'qualified', 'fits the pilot');
select t.ok((select current_step = 'qualification' and next_action = 'Commercial review (pilot offered)' from public.workflow_monitor
              where definition_code = 'WF01' and aggregate_id = (select id::text from p)), 'B65: ops qualification advances WF01; next action is the commercial review');

-- the worker consumes the event (runtime functions only)
select t.as_service();
create temp table ev as select id from app_private.outbox where topic = 'prospect.created' and aggregate_id = (select id::text from p); grant all on ev to public;
select count(*) from app_private.outbox_claim(50);
select app_private.outbox_complete((select id from ev));
select t.ok((select status = 'consumed' and attempts = 1 from public.workflow_step_runs where causation_id = 'outbox:' || (select id from ev)),
  'B65: worker completion marks the event step consumed');

-- dead letter: the instance fails visibly, HQ requeues through the governed control, the worker recovers it
select t.as_user(null);
select public.submit_merchant_interest('{"business_name":"Synthetic Deli","contact_email":"wf01-dead@example.test","consent_to_contact":true}');
select t.as_service();
create temp table p2 as select id from public.merchant_prospects where contact_email = 'wf01-dead@example.test'; grant all on p2 to public;
create temp table ev2 as select id from app_private.outbox where topic = 'prospect.created' and aggregate_id = (select id::text from p2); grant all on ev2 to public;
update app_private.outbox set max_attempts = 1 where id = (select id from ev2);           -- prerequisite only: fail fast
select count(*) from app_private.outbox_claim(50);
select app_private.outbox_fail((select id from ev2), 'handler exploded');
select t.ok((select status from app_private.outbox where id = (select id from ev2)) = 'dead', 'B65: the event dead-letters');
select t.ok((select display_status = 'failed' and dead_letters = 1 and owner_role = 'hq' and next_action like 'Requeue%'
               from public.workflow_monitor where definition_code = 'WF01' and aggregate_id = (select id::text from p2)),
  'B65: a dead letter fails the workflow with a visible intervention path');
select t.ok((select last_error = 'handler exploded' from public.workflow_step_runs where causation_id = 'outbox:' || (select id from ev2)), 'B65: the step keeps the error');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.workflow_requeue((select i.id from public.workflow_instances i where i.definition_code = 'WF01' and i.aggregate_id = (select id::text from p2)), 'retry after fix')$$,
  '42501', 'B65: a dispatcher cannot requeue dead letters');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.ok(public.workflow_requeue((select i.id from public.workflow_instances i where i.definition_code = 'WF01' and i.aggregate_id = (select id::text from p2)), 'retry after fix') = 1,
  'B65: HQ requeues the instance''s dead letter');
select t.as_service();
select t.ok((select status = 'running' from public.workflow_instances where definition_code = 'WF01' and aggregate_id = (select id::text from p2)), 'B65: the requeued workflow is running again');
select t.ok((select status = 'retrying' from public.workflow_step_runs where causation_id = 'outbox:' || (select id from ev2)), 'B65: the step is retrying');
select count(*) from app_private.outbox_claim(50);
select app_private.outbox_complete((select id from ev2));
select t.ok((select status = 'consumed' from public.workflow_step_runs where causation_id = 'outbox:' || (select id from ev2)), 'B65: the recovered step is consumed');
select t.ok(exists (select 1 from public.audit_events where action = 'outbox.requeued' and entity_id = (select id::text from ev2)), 'B65: the intervention is audited');

-- terminal outcome (lost) closes the instance; a late signal does not reopen it
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.advance_prospect((select id from p2), 'lost', 'not a fit');
select t.as_service();
select t.ok((select status = 'cancelled' and outcome = 'lost' and completed_at is not null from public.workflow_instances where definition_code = 'WF01' and aggregate_id = (select id::text from p2)),
  'B65: a lost prospect ends WF01 as cancelled/lost');

-- idempotency: the same causation twice records one step run
select app_private.wf_signal('prospect', 'contacted', (select id::text from p), null, null, 'replay-test-1', '{}');
select app_private.wf_signal('prospect', 'contacted', (select id::text from p), null, null, 'replay-test-1', '{}');
select t.ok((select count(*) from public.workflow_step_runs where causation_id = 'replay-test-1') = 1, 'B65: a replayed signal has no second effect');
select app_private.wf_signal('prospect', 'qualified', 'no-such-prospect', null, null, 'orphan-1', '{}');
select t.ok(not exists (select 1 from public.workflow_step_runs where causation_id = 'orphan-1'), 'B65: a non-starting signal without an instance is ignored');

-- stuck detection (clock fixture)
update public.workflow_instances set last_progress_at = now() - interval '30 days' where definition_code = 'WF01' and aggregate_id = (select id::text from p);
select t.ok((select display_status from public.workflow_monitor where definition_code = 'WF01' and aggregate_id = (select id::text from p)) = 'stuck',
  'B65: an open workflow past its SLA without progress is shown as stuck');

-- WF02 + WF15 from a real booking and cancellation; tenant visibility
select t.as_user('00000000-0000-0000-0000-0000000000a2');
create temp table o as select public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('WF-SQL-1'), 'idem-wf-sql-1') id; grant all on o to public;
select t.ok((select count(*) from public.workflow_instances where definition_code = 'WF02' and aggregate_id = (select id::text from o)) = 1, 'B65: booking starts WF02 (merchant sees it)');
select public.transition_order((select id from o), 'cancelled', 'changed mind');
select t.as_service();
select t.ok((select status = 'cancelled' and outcome = 'cancelled' from public.workflow_instances where definition_code = 'WF02' and aggregate_id = (select id::text from o)),
  'B65: cancellation ends WF02 as cancelled');
select t.ok((select status = 'completed' and outcome = 'cancelled' from public.workflow_instances where definition_code = 'WF15' and aggregate_id = (select id::text from o)),
  'B65: cancellation runs WF15 to its terminal step');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) from public.workflow_instances where aggregate_id = (select id::text from o)) = 0, 'B65: another merchant cannot see the instance');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok((select count(*) from public.workflow_monitor) = 0, 'B65: a customer sees no workflow instances');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select count(*) from public.workflow_instances where aggregate_id = (select id::text from o)) = 2, 'B65: finance sees both instances');
select t.throws($$insert into public.workflow_instances (definition_code, definition_version, aggregate_kind, aggregate_id) values ('WF02', 1, 'order', 'x')$$,
  '42501', 'B65: clients cannot write workflow instances');
select t.throws($$update public.workflow_step_runs set status = 'consumed'$$, '42501', 'B65: clients cannot write step runs');
select t.as_user(null);
select t.throws($$select count(*) from public.workflow_instances$$, '42501', 'B65: anon cannot read workflow instances');
