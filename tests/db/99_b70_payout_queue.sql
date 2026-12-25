-- B70: the finance payout queue names the courier without opening profiles to finance.
\ir _helpers.sql
\ir _fixtures.sql
-- prerequisite fixture only: one held payout for e1 (settlement normally creates it)
update public.profiles set display_name = 'eve' where id = '00000000-0000-0000-0000-0000000000e1';
insert into public.payout_instructions (courier_user_id, amount_cents, provider, status, hold_reason, idempotency_key)
values ('00000000-0000-0000-0000-0000000000e1', 1374, 'simulated', 'HELD', 'screening missing', 'b70-fixture-1');

select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select count(*) = 0 from public.profiles where id = '00000000-0000-0000-0000-0000000000e1'), 'B70: finance still cannot read another user''s profile');
select t.ok((select courier_name = 'eve' and amount_cents = 1374 and status = 'HELD' from public.finance_payout_queue() limit 1), 'B70: finance sees the courier name, amount and hold');
select t.ok((select count(*) = 1 from public.finance_payout_queue()), 'B70: one row per open payout');

select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws($$select * from public.finance_payout_queue()$$, 'finance only', 'B70: a courier cannot read the queue');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select * from public.finance_payout_queue()$$, 'finance only', 'B70: a merchant owner cannot read the queue');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select * from public.finance_payout_queue()$$, 'finance only', 'B70: a dispatcher cannot read the queue');
select t.as_user(null);
select t.throws($$select * from public.finance_payout_queue()$$, 'permission denied', 'B70: anon cannot call it');
