-- B64 business events that feed the agent workforce: capacity shortage, offer rejection, daily close, reconciliation difference.
\ir _helpers.sql
\ir _fixtures.sql
create temp table k as select gen_random_uuid() route; grant all on k to public;

-- capacity.shortage: operations only, at most one event per route per hour
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.report_capacity_shortage((select route from k), '{}')$$, '42501', 'B64: a customer cannot report a capacity shortage');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select public.report_capacity_shortage((select route from k), '{}')$$, '42501', 'B64: a merchant dispatcher cannot report a platform shortage');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok(public.report_capacity_shortage((select route from k), '{"candidates":2}'), 'B64: ops reports a shortage');
select t.ok(not public.report_capacity_shortage((select route from k), '{"candidates":2}'), 'B64: a second report within the hour is suppressed');
select t.as_service();
select t.ok((select count(*) from app_private.outbox where topic = 'capacity.shortage' and aggregate_id = (select route::text from k)) = 1,
  'B64: exactly one capacity.shortage event is emitted');
select t.ok((select (payload ->> 'candidates')::int = 2 from app_private.outbox where topic = 'capacity.shortage' and aggregate_id = (select route::text from k)),
  'B64: the shortage event carries the dispatcher''s detail');

-- daily close: ops only, once per day, append-only, emits for SAGE and (when unbalanced) FINN
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.close_operating_day('2026-01-05')$$, '42501', 'B64: a customer cannot close the operating day');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
create temp table c as select public.close_operating_day('2026-01-05') m; grant all on c to public;
select t.ok((select (m ->> 'reconciled')::boolean from c), 'B64: a seed day with a balanced ledger closes reconciled');
select t.ok((select m ? 'orders_created' and m ? 'trial_balance_cents' and m ? 'outbox_dead' from c), 'B64: the close records the operating metrics');
select t.throws($$select public.close_operating_day('2026-01-05')$$, '23505', 'B64: a day cannot be closed twice');
select t.as_service();
select t.ok((select count(*) from app_private.outbox where topic = 'operations.day_closed' and aggregate_id = '2026-01-05') = 1, 'B64: the close emits operations.day_closed');
select t.ok(not exists (select 1 from app_private.outbox where topic = 'finance.reconciliation_difference' and aggregate_id = '2026-01-05'),
  'B64: a reconciled close emits no reconciliation difference');
select t.ok(exists (select 1 from public.audit_events where action = 'operations.day_closed' and entity_id = '2026-01-05'), 'B64: the close is audited');
select t.throws($$update public.operating_day_closes set reconciled = false where day = '2026-01-05'$$, '42501', 'B64: a recorded close cannot be edited');
select t.throws($$delete from public.operating_day_closes where day = '2026-01-05'$$, '42501', 'B64: a recorded close cannot be deleted');

-- an unbalanced ledger: the close is not reconciled and FINN's event is emitted
-- (fixture only: the balance guard is bypassed by the superuser to model corruption the close must detect)
set session_replication_role = replica;
insert into public.journal_entries (id, idempotency_key, kind, memo) values ('00000000-0000-0000-0000-00000000b064', 'b64-test-imbalance', 'adjustment', 'B64 test imbalance');
insert into public.journal_lines (entry_id, line_no, account_code, amount_cents) values ('00000000-0000-0000-0000-00000000b064', 1, '1000', 125);
set session_replication_role = origin;
select t.as_user('00000000-0000-0000-0000-0000000000f2');
create temp table c2 as select public.close_operating_day('2026-01-06') m; grant all on c2 to public;
select t.as_service();
select t.ok(not (select (m ->> 'reconciled')::boolean from c2), 'B64: an unbalanced ledger closes unreconciled');
select t.ok((select (payload ->> 'trial_balance_cents')::int = 125 and payload ->> 'source' = 'daily_close'
             from app_private.outbox where topic = 'finance.reconciliation_difference' and aggregate_id = '2026-01-06'),
  'B64: the difference event carries the trial balance for FINN');

-- read access: platform ops and finance only
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select count(*) from public.operating_day_closes) = 2, 'B64: finance reads the daily closes');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.operating_day_closes) = 0, 'B64: a merchant owner sees no platform closes');
select t.as_service();
