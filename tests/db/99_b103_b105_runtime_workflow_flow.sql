-- B103-B105: claim order, versions of a workflow, and who may call the new functions.
\ir _helpers.sql
\ir _fixtures.sql
create temp table got (n serial, id bigint, aggregate_id text, epoch bigint);

-- ---------------------------------------------------------------- B103: order within a record
update app_private.outbox set status = 'done' where status = 'pending';
insert into app_private.outbox (topic, aggregate_id) select 'probe.b103', 'r' || (g % 3) from generate_series(1, 30) g;
insert into got (id, aggregate_id, epoch) select id, aggregate_id, lease_epoch from app_private.outbox_claim(20, 'worker.a');
select t.ok((select count(*) = 20 and bool_and(id > prev) from (select id, lag(id, 1, 0::bigint) over (order by n) prev from got) x), 'B103: a batch comes in the order it happened');
select t.ok((select count(*) = 0 from app_private.outbox_claim(20, 'worker.b')), 'B103: a second worker leaves the rest of those records alone');
select app_private.outbox_defer(array(select id from got where n > 1), 'worker.b');
select t.ok((select count(*) = 20 from app_private.outbox where status = 'processing'), 'B103: only the owner can give a claim back');
select app_private.outbox_defer(array(select id from got where n > 1), 'worker.a');
select t.ok((select bool_and(attempts = 0) from app_private.outbox where id in (select id from got where n > 1)), 'B103: handing back costs no attempt');
select app_private.outbox_fail((select id from got where n = 1), (select epoch from got where n = 1), 'worker.a', 'boom');
create temp table again as select * from app_private.outbox_claim(50, 'worker.a');
select t.ok((select count(*) = 20 from again) and not exists (select 1 from again where aggregate_id = (select aggregate_id from got where n = 1)),
  'B103: a record waits for its failed event; the others carry on');
update app_private.outbox set status = 'dead' where id = (select id from got where n = 1);
select t.ok((select count(*) = 9 from app_private.outbox_claim(50, 'worker.a')), 'B103: a dead letter does not hold up what follows');

-- ---------------------------------------------------------------- B104: an open workflow finishes on its own version
insert into public.workflow_steps (definition_code, definition_version, seq, step_key, name, source, match_value, kind, automation, terminal_status, outcome)
select code, version, 90, 'legacy_end', 'Legacy end', 'probe', 'end', 'state', 'AUTOMATED_LOCAL', 'completed', 'legacy' from public.workflow_definitions where code = 'WF19' and status = 'active';
insert into public.workflow_instances (definition_code, definition_version, aggregate_kind, aggregate_id, current_step, current_seq)
select code, version, aggregate_kind, 'b104-old', 'severity', 2 from public.workflow_definitions where code = 'WF19' and status = 'active';
select app_private.wf_redefine('WF19', null, null, '[["opened","Opened","probe","start","state","AUTOMATED_LOCAL","S"],["shared","Shared","probe","end","state","MANUAL","T",null,null,"new"]]', 'test');
select app_private.wf_signal('probe', 'start', 'b104-new', null, null, 'p:1');
select app_private.wf_signal('probe', 'start', 'b104-old', null, null, 'p:2');
select app_private.wf_signal('probe', 'end', a, null, null, 'p:3') from unnest(array['b104-new','b104-old']) a;
select t.ok((select status = 'completed' and outcome = 'legacy' from public.workflow_instances where aggregate_id = 'b104-old'), 'B104: the open instance ends on the step of its own version');
select t.ok((select count(*) = 1 from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id where i.aggregate_id = 'b104-old'), 'B104: and takes no step of the new one');
select t.ok((select status = 'completed' and outcome = 'new' from public.workflow_instances where aggregate_id = 'b104-new'), 'B104: a new instance uses the new version');

-- ---------------------------------------------------------------- who may call what
select t.ok(not has_function_privilege(r, f, 'execute'), format('B103-B105: %s cannot call %s', r, f))
  from unnest(array['anon','authenticated']) r, unnest(array['public.record_worker_timers(text,jsonb)','public.replay_workflow_signals()','public.begin_agent_execution(uuid)',
    'public.finish_agent_execution(uuid,text,text,text,jsonb)','app_private.outbox_defer(bigint[],text)']) f;
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.runtime_incidents()$$, 'platform operations only', 'B103: a merchant cannot read the runtime state');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok(public.runtime_incidents() ? 'timers', 'B103: operations can');
reset role;
