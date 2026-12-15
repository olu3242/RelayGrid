-- B50 operational pruning: only finished operational rows go; dead letters, live windows and business records stay.
\ir _helpers.sql
\ir _fixtures.sql
create temp table before_counts as select
  (select count(*) from public.audit_events) audit, (select count(*) from public.order_events) order_events,
  (select count(*) from app_private.outbox where status = 'dead') dead;
grant all on before_counts to public;

insert into app_private.outbox (topic, payload, status, processed_at) values
  ('test.prune', '{}', 'done', now() - interval '20 days'), ('test.prune', '{}', 'done', now() - interval '20 days'),
  ('test.prune', '{}', 'done', now() - interval '2 days'),
  ('test.prune', '{}', 'dead', now() - interval '90 days'),
  ('test.prune', '{}', 'pending', null);
insert into app_private.rate_limit_buckets values
  ('signin_ip', repeat('a', 64), now() - interval '3 hours', 4),          -- 15-minute window closed long ago
  ('signin_ip', repeat('b', 64), now() - interval '5 minutes', 4),        -- live window
  ('recovery_account', repeat('c', 64), now() - interval '90 minutes', 1); -- 1-hour window closed 30 min ago: kept (grace)
insert into app_private.worker_heartbeats (worker_id, last_beat_at) values ('worker.gone', now() - interval '40 days'), ('worker.live', now());

select t.throws($$set role authenticated; select app_private.prune_operational()$$, '42501', 'B50: clients cannot prune');
create temp table r as select app_private.prune_operational() j; grant all on r to public;
select t.ok((select (j ->> 'outbox_done')::int >= 2 from r), 'B50: done events past 14 days are pruned');
select t.ok((select count(*) from app_private.outbox where topic = 'test.prune' and status = 'done') = 1, 'B50: a recent done event is kept');
select t.ok((select count(*) from app_private.outbox where topic = 'test.prune' and status = 'dead') = 1, 'B50: dead letters are never pruned');
select t.ok((select count(*) from app_private.outbox where topic = 'test.prune' and status = 'pending') = 1, 'B50: pending events are never pruned');
select t.ok((select count(*) from app_private.rate_limit_buckets where subject = repeat('a', 64)) = 0, 'B50: a long-closed rate window is pruned');
select t.ok((select count(*) from app_private.rate_limit_buckets where subject in (repeat('b', 64), repeat('c', 64))) = 2,
  'B50: live and recently closed rate windows are kept');
select t.ok(not exists (select 1 from app_private.worker_heartbeats where worker_id = 'worker.gone')
            and exists (select 1 from app_private.worker_heartbeats where worker_id = 'worker.live'), 'B50: only heartbeats silent for 30 days are pruned');
select t.ok((select audit = (select count(*) from public.audit_events) and order_events = (select count(*) from public.order_events)
               and dead = (select count(*) from app_private.outbox where status = 'dead' and topic <> 'test.prune') from before_counts),
  'B50: audit, order history and existing dead letters are untouched');

-- batch limit: a backlog is worked down, not deleted in one statement
insert into app_private.outbox (topic, payload, status, processed_at) select 'test.prune.bulk', '{}', 'done', now() - interval '30 days' from generate_series(1, 25);
select t.ok((app_private.prune_operational(10)) ->> 'outbox_done' = '10', 'B50: a batch deletes at most p_batch events');
select t.ok((select count(*) from app_private.outbox where topic = 'test.prune.bulk') = 15, 'B50: the rest waits for the next tick');
select t.ok((app_private.prune_operational(0)) ->> 'batch' = '1', 'B50: the batch size is clamped to at least one');
