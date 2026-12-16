-- B78 runtime fencing (L21): lease epochs, fenced completion/failure, recovery log, agent-run dedupe, runtime_status access.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.outbox set status = 'done';                              -- isolate from fixture events
select app_private.emit('test.b78', null, 'a', '{}');
create temp table ev as select id from app_private.outbox where topic = 'test.b78';
grant select on ev to public;

select t.ok((select count(*) from app_private.outbox_claim(10, 'worker.one')) = 1, 'B78: worker.one claims the event');
select t.ok((select lease_epoch from app_private.outbox where id = (select id from ev)) = 1, 'B78: a claim issues lease epoch 1');

select t.ok(not app_private.outbox_fence((select id from ev), 0, 'worker.one'), 'B78: a wrong epoch is fenced');
select t.ok(not app_private.outbox_fence((select id from ev), 1, 'worker.two'), 'B78: another worker is fenced');
select t.ok((select count(*) from app_private.runtime_recovery_log where kind = 'fenced' and outbox_id = (select id from ev)) = 2,
  'B78: each fenced attempt is recorded');
begin;
select t.ok(app_private.outbox_fence((select id from ev), 1, 'worker.one'), 'B78: the lease holder passes the fence');
select t.ok(current_setting('app.source_event', true) = 'outbox:' || (select id from ev), 'B78: the fence sets the source event for dedupe');
commit;

-- worker.one stalls before it starts; its lease expires and worker.two takes over (epoch 2)
update app_private.outbox set claimed_at = now() - interval '6 minutes' where id = (select id from ev);
select t.ok((select count(*) from app_private.outbox_claim(10, 'worker.two')) = 1, 'B78: the expired lease is reclaimed');
select t.ok((select lease_epoch = 2 and claimed_by = 'worker.two' from app_private.outbox where id = (select id from ev)), 'B78: the new claim holds epoch 2');
select t.ok((select count(*) from app_private.runtime_recovery_log where kind = 'lease_expired' and outbox_id = (select id from ev)) = 1,
  'B78: the lease expiry is recorded');

select t.throws(format($$select app_private.outbox_complete(%s, 1, 'worker.one')$$, (select id from ev)), '40001',
  'B78: the stale worker cannot complete the event');
select t.ok(not app_private.outbox_fail((select id from ev), 1, 'worker.one', 'late failure'), 'B78: a stale failure is ignored');
select t.ok((select status = 'processing' and claimed_by = 'worker.two' and last_error not like 'late failure%' from app_private.outbox where id = (select id from ev)),
  'B78: the stale failure did not clobber the live lease');
select app_private.outbox_complete((select id from ev), 2, 'worker.two');
select t.ok((select status from app_private.outbox where id = (select id from ev)) = 'done', 'B78: the lease holder completes the event');

-- dead letter and requeue are recovery history
select app_private.emit('test.b78.dead', null, 'd', '{}');
update app_private.outbox set max_attempts = 1 where topic = 'test.b78.dead';
select count(*) from app_private.outbox_claim(10, 'worker.three');
select t.ok(app_private.outbox_fail((select id from app_private.outbox where topic = 'test.b78.dead'), 1, 'worker.three', 'boom'), 'B78: the holder records the failure');
select t.ok((select status from app_private.outbox where topic = 'test.b78.dead') = 'dead', 'B78: attempts spent -> dead');
select t.ok(exists (select 1 from app_private.runtime_recovery_log where kind = 'dead_lettered' and topic = 'test.b78.dead'), 'B78: the dead letter is recorded');
update app_private.outbox set status = 'pending', attempts = 0, next_attempt_at = now() where topic = 'test.b78.dead';
select t.ok(exists (select 1 from app_private.runtime_recovery_log where kind = 'requeued' and topic = 'test.b78.dead'), 'B78: the requeue is recorded');

-- release is recorded
select count(*) from app_private.outbox_claim(10, 'worker.four');
select t.ok(app_private.outbox_release(array(select id from app_private.outbox where topic = 'test.b78.dead'), 'worker.four') = 1, 'B78: unstarted claim released');
select t.ok(exists (select 1 from app_private.runtime_recovery_log where kind = 'released' and worker = 'worker.four'), 'B78: the release is recorded');

-- agent runs dedupe on the source event
select set_config('app.source_event', 'outbox:424242', false);
create temp table runs as select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"denied","mode":"simulated",
  "action":"ledger.transfer","capability":"propose.message_draft","confidence":0.99,"evidence":["x"],"denial_reason":"forbidden"}') id;
insert into runs select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"denied","mode":"simulated",
  "action":"ledger.transfer","capability":"propose.message_draft","confidence":0.99,"evidence":["x"],"denial_reason":"forbidden"}');
select t.ok((select count(distinct id) from runs) = 1, 'B78: a redelivered event returns the same agent run');
select t.ok((select count(*) from public.agent_runs where source_event = 'outbox:424242') = 1, 'B78: one agent run per (agent, source event)');
select set_config('app.source_event', '', false);
select t.ok(public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"denied","mode":"simulated",
  "action":"ledger.transfer","capability":"propose.message_draft","confidence":0.99,"evidence":["x"],"denial_reason":"forbidden"}')
  <> (select id from runs limit 1), 'B78: runs outside an event are not deduped');

-- observability access
select t.ok((select public.runtime_status() ? 'recovery' and public.runtime_status() ? 'in_flight'), 'B78: runtime_status reports in-flight work and recovery history');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok(jsonb_array_length(public.runtime_status()->'recovery') > 0, 'B78: platform operations can read runtime status');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.runtime_status()$$, '42501', 'B78: merchant users cannot read runtime status');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select app_private.outbox_fence(1, 1, 'x')$$, '42501', 'B78: clients cannot drive the fence');
reset role;
