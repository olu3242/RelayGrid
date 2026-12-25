-- B33 reliability: heartbeat, health snapshot, alert lifecycle, dead-letter requeue.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';

select t.as_service(null);
select t.ok((public.ops_health()->'outbox') ? 'dead', 'B33: health snapshot exposes outbox depth');
select t.ok((public.evaluate_alerts()->'active') ? 'worker_missing', 'B33: no heartbeat ever -> worker_missing alert');
select t.ok((select count(*) = 1 from public.ops_alerts where rule = 'worker_missing' and status = 'open'), 'B33: alert raised once');
select public.evaluate_alerts();
select t.ok((select count(*) = 1 from public.ops_alerts where rule = 'worker_missing'), 'B33: re-evaluation does not duplicate an active alert');
select t.ok((select count(*) >= 1 from app_private.outbox where topic = 'ops.alert_raised'), 'B33: raising an alert emits an event');

select public.worker_heartbeat('worker-1', 3, 0, 'test');
select public.worker_heartbeat('worker-1', 2, 1, null);
select t.ok((select processed = 5 and failed = 1 and version = 'test' from app_private.worker_heartbeats where worker_id = 'worker-1'), 'B33: heartbeat accumulates counters');
select t.ok(not ((public.evaluate_alerts()->'active') ? 'worker_missing'), 'B33: fresh heartbeat clears worker alerts');
select t.ok((select status = 'resolved' and resolved_at is not null from public.ops_alerts where rule = 'worker_missing'), 'B33: alert resolved, history kept');
update app_private.worker_heartbeats set last_beat_at = now() - interval '10 minutes';
select t.ok((public.evaluate_alerts()->'active') ? 'worker_stale', 'B33: stale heartbeat -> worker_stale alert');
select public.worker_heartbeat('worker-1', 0, 0);

-- dead letters
insert into app_private.outbox (topic, payload, status, attempts, last_error) values ('test.dead', '{}', 'dead', 8, 'boom');
create temp table dl as select id from app_private.outbox where topic = 'test.dead'; grant all on dl to public;
select t.ok((public.evaluate_alerts()->'active') ? 'dead_letters', 'B33: dead letter -> alert');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.ops_health()$$, 'platform operations only', 'B33: merchants cannot read operational health');
select t.throws($$select * from public.list_dead_letters()$$, 'platform operations only', 'B33: merchants cannot list dead letters');
select t.ok((select count(*) = 0 from public.ops_alerts), 'B33: merchants cannot read alerts');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) = 1 from public.list_dead_letters() where topic = 'test.dead'), 'B33: staff see dead letters');
select t.throws(format($$select public.requeue_dead_letter(%s, 'retry after fix')$$, (select id from dl)),
  'owner or admin only', 'B33: dispatchers cannot requeue');
select t.throws(format($$select public.acknowledge_alert(%L, '')$$, (select id from public.ops_alerts where rule = 'dead_letters')), 'note required', 'B33: acknowledgement needs a note');
select public.acknowledge_alert((select id from public.ops_alerts where rule = 'dead_letters'), 'looking into it');
select t.ok((select status = 'acknowledged' and acknowledged_by = '00000000-0000-0000-0000-0000000000f2' from public.ops_alerts where rule = 'dead_letters'), 'B33: alert acknowledged by name');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.requeue_dead_letter((select id from dl), 'retry after fix');
select t.as_service(null);
select t.ok((select status = 'pending' and attempts = 0 from app_private.outbox where topic = 'test.dead'), 'B33: requeued dead letter is pending again');
select t.ok((select count(*) = 1 from public.audit_events where action = 'outbox.requeued'), 'B33: requeue audited');
select t.ok(not ((public.evaluate_alerts()->'active') ? 'dead_letters'), 'B33: acknowledged alert resolves when the condition clears');
select t.throws($$select public.worker_heartbeat('BAD ID!', 0, 0)$$, '23514', 'B33: worker id validated');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.evaluate_alerts()$$, '42501', 'B33: alert evaluation is server-side only');
