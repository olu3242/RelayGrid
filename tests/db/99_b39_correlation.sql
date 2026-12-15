-- B39 correlation: the transaction-local app.correlation_id is stamped on audit, order-event and outbox rows.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;

select t.as_user('00000000-0000-0000-0000-0000000000a2');
select set_config('app.correlation_id', '7a1c0e52-3f4b-4c8e-9d2a-0b1c2d3e4f50', false);
insert into ids values ('o1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('CORR-1'), 'idem-corr-0001'));
select t.as_service(null);
select t.ok((select bool_and(correlation_id = '7a1c0e52-3f4b-4c8e-9d2a-0b1c2d3e4f50') from public.order_events where order_id = (select v from ids where k = 'o1')),
  'B39: order events carry the request correlation id');
select t.ok((select bool_and(correlation_id = '7a1c0e52-3f4b-4c8e-9d2a-0b1c2d3e4f50') from app_private.outbox where aggregate_id = (select v::text from ids where k = 'o1')),
  'B39: outbox events carry it (the worker re-establishes it downstream)');

-- an explicitly supplied id wins over the session setting
select app_private.emit('test.explicit', null, 'corr-explicit', '{}', '11111111-2222-4333-8444-555555555555');
select t.ok((select correlation_id = '11111111-2222-4333-8444-555555555555' from app_private.outbox where aggregate_id = 'corr-explicit'),
  'B39: an explicit correlation id is never overwritten');

-- audit rows (text column): any well-formed id, including non-UUID caller ids
select set_config('app.correlation_id', 'req-incident-0042', false);
select app_private.audit(null, 'test.correlated', 'test', 'corr-1');
select t.ok((select correlation_id = 'req-incident-0042' from public.audit_events where action = 'test.correlated'), 'B39: audit events carry the correlation id');
select app_private.emit('test.non_uuid', null, 'corr-non-uuid', '{}');
select t.ok((select correlation_id is null from app_private.outbox where aggregate_id = 'corr-non-uuid'),
  'B39: a non-UUID id is not forced into uuid columns (audit and logs keep it)');

-- malformed values are ignored, and no setting means no stamp
select set_config('app.correlation_id', 'bad id; drop', false);
select app_private.audit(null, 'test.malformed', 'test', 'corr-2');
select t.ok((select correlation_id is null from public.audit_events where action = 'test.malformed'), 'B39: a malformed correlation id is ignored');
select set_config('app.correlation_id', '', false);
select app_private.audit(null, 'test.none', 'test', 'corr-3');
select t.ok((select correlation_id is null from public.audit_events where action = 'test.none'), 'B39: no correlation in scope, no stamp');
select t.throws($$update public.audit_events set correlation_id = 'rewritten-0001' where action = 'test.none'$$, '42501', 'B39: audit stays append-only');
