-- B49 outbox lease: a worker that dies mid-event no longer strands it in 'processing'; a stopping worker hands unstarted
-- events back without spending an attempt.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.outbox set status = 'done';                              -- isolate from fixture events
select app_private.emit('test.lease', null, 'a', '{}');
select app_private.emit('test.lease', null, 'b', '{}');

select t.ok((select count(*) from app_private.outbox_claim(10, 'worker.one')) = 2, 'B49: claim returns both pending events');
select t.ok((select bool_and(claimed_by = 'worker.one' and claimed_at is not null and status = 'processing' and attempts = 1)
               from app_private.outbox where topic = 'test.lease'), 'B49: each claim is leased to its worker with a timestamp');
select t.ok((select count(*) from app_private.outbox_claim(10, 'worker.two')) = 0, 'B49: a live lease is not taken by another worker');
select t.ok(app_private.outbox_reclaim_stale() = 0, 'B49: nothing is reclaimed inside the lease');

-- worker.one dies: its leases age past outbox_lease_seconds (300 s)
update app_private.outbox set claimed_at = now() - interval '6 minutes' where topic = 'test.lease';
select t.ok((select count(*) from app_private.outbox_claim(10, 'worker.two')) = 2, 'B49: expired leases are reclaimed and claimed by the next worker');
select t.ok((select bool_and(claimed_by = 'worker.two' and attempts = 2 and last_error like 'lease expired after 300s (worker worker.one%')
               from app_private.outbox where topic = 'test.lease'), 'B49: the reclaim is recorded against the dead worker and counts as an attempt');

-- attempts are spent: an expired lease dead-letters instead of looping
update app_private.outbox set claimed_at = now() - interval '6 minutes', attempts = max_attempts where aggregate_id = 'a' and topic = 'test.lease';
select t.ok(app_private.outbox_reclaim_stale() = 1, 'B49: exactly the expired lease is reclaimed');
select t.ok((select status from app_private.outbox where aggregate_id = 'a' and topic = 'test.lease') = 'dead', 'B49: a reclaim with no attempts left dead-letters');

-- graceful release: only the holder can release, and the attempt is refunded
select t.ok(app_private.outbox_release(array(select id from app_private.outbox where aggregate_id = 'b' and topic = 'test.lease'), 'worker.one') = 0,
  'B49: a worker cannot release another worker''s lease');
select t.ok(app_private.outbox_release(array(select id from app_private.outbox where aggregate_id = 'b' and topic = 'test.lease'), 'worker.two') = 1,
  'B49: the holder releases an unstarted event');
select t.ok((select status = 'pending' and attempts = 1 and claimed_by is null and claimed_at is null from app_private.outbox where aggregate_id = 'b' and topic = 'test.lease'),
  'B49: a released event is pending again with its attempt refunded');

-- complete and fail clear the lease
select app_private.outbox_claim(10, 'worker.three');
select app_private.outbox_complete(id) from app_private.outbox where aggregate_id = 'b' and topic = 'test.lease';
select t.ok((select status = 'done' and claimed_at is null and claimed_by is null from app_private.outbox where aggregate_id = 'b' and topic = 'test.lease'),
  'B49: completion clears the lease');
select app_private.emit('test.lease', null, 'c', '{}');
select t.ok((select count(*) = 1 and bool_and(claimed_at is not null) from app_private.outbox_claim(1)),
  'B49: a one-argument claim still resolves and is still leased (claimed_at set even without a worker id)');

-- clients still cannot drive the outbox
select t.throws($$set role authenticated; select app_private.outbox_release(array[1::bigint], 'x')$$, '42501', 'B49: clients cannot release outbox leases');
select t.throws($$set role authenticated; select app_private.outbox_reclaim_stale()$$, '42501', 'B49: clients cannot reclaim outbox leases');
