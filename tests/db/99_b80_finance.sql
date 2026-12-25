-- B80: merchant invoices + aging, fleet payable and fleet payouts, provider pull reconciliation, explicit failures.
\ir _helpers.sql
\ir _fixtures.sql
-- prerequisites only: courier profiles (e1 independent, e2 Mission Fleet) and receivable/payable postings as
-- settlement would make them. The behaviour under test (invoicing, reclass, payouts, reconciliation) runs through the RPCs.
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.41,"home_lng":-98.49}');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"suv","home_lat":29.41,"home_lng":-98.49}');
select t.as_service();
create temp table ids (k text primary key, v uuid);
grant all on ids to public;
create function t.id(k text) returns uuid language sql stable as $$ select v from ids where ids.k = $1 $$;
select app_private.post_entry('b80-fx-rev-1', 'revenue_recognition', null, 'delivery A-1', jsonb_build_array(
  jsonb_build_object('account','1100','amount_cents',2500,'organization_id','10000000-0000-0000-0000-00000000000a'),
  jsonb_build_object('account','4000','amount_cents',-2500)));
select app_private.post_entry('b80-fx-rev-2', 'return_charge', null, 'return A-2 (merchant responsible)', jsonb_build_array(
  jsonb_build_object('account','1100','amount_cents',800,'organization_id','10000000-0000-0000-0000-00000000000a'),
  jsonb_build_object('account','4000','amount_cents',-800)));
select app_private.post_entry('b80-fx-credit', 'credit', null, 'service credit', jsonb_build_array(
  jsonb_build_object('account','4000','amount_cents',300),
  jsonb_build_object('account','1100','amount_cents',-300,'organization_id','10000000-0000-0000-0000-00000000000a')));
select app_private.post_entry('b80-fx-pay-e1', 'courier_accrual', null, 'route pay e1', jsonb_build_array(
  jsonb_build_object('account','5000','amount_cents',1500),
  jsonb_build_object('account','2000','amount_cents',-1500,'courier_user_id','00000000-0000-0000-0000-0000000000e1')));
select app_private.post_entry('b80-fx-pay-e2', 'courier_accrual', null, 'route pay e2 (fleet driver)', jsonb_build_array(
  jsonb_build_object('account','5000','amount_cents',1800),
  jsonb_build_object('account','2000','amount_cents',-1800,'courier_user_id','00000000-0000-0000-0000-0000000000e2')));

------------------------------------------------------------------------------ invoices
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
insert into ids select 'inv', public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000a', current_date - 1, current_date + 1, 15);
select t.ok((select charges_cents = 3300 and credits_cents = 300 and total_cents = 3000 and due_on = current_date + 16
  and invoice_number like 'INV-%-0001' from public.merchant_invoices where id = t.id('inv')), 'B80: invoice totals charges 3300, credits 300, total 3000');
select t.ok((select count(*) = 3 and sum(amount_cents) = 3000 from public.merchant_invoice_lines where invoice_id = t.id('inv')), 'B80: one line per receivable entry, lines sum to the total');
select t.ok(public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000a', current_date - 1, current_date + 1, 15) = t.id('inv'), 'B80: issuing the same period again returns the same invoice');
select t.throws($$select public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000a', current_date - 1, current_date + 2, 15)$$, 'nothing to invoice', 'B80: an entry is never invoiced twice (overlapping period has nothing new)');
select t.throws($$select public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000f', current_date - 1, current_date, 15)$$, 'merchant organizations', 'B80: invoices go to merchants only');
select t.throws($$select public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000a', current_date - 200, current_date, 15)$$, 'up to 92 days', 'B80: invoice period is bounded');
select t.ok((select policy_snapshot ? 'payments_mode' and simulated from public.merchant_invoices where id = t.id('inv')), 'B80: invoice snapshots the policy and is marked simulated');
select t.ok((select aging_bucket = 'current' and outstanding_cents = 3000 and collected_cents = 0 from public.merchant_receivables where invoice_id = t.id('inv')), 'B80: aging shows the invoice current and fully outstanding');
select t.as_service();
select t.throws(format($$update public.merchant_invoices set total_cents = 1 where id = %L$$, t.id('inv')), 'immutable', 'B80: issued invoice amounts are immutable');
select t.throws(format($$delete from public.merchant_invoices where id = %L$$, t.id('inv')), 'retained', 'B80: invoices cannot be deleted');
select t.throws(format($$update public.merchant_invoice_lines set amount_cents = 1 where invoice_id = %L$$, t.id('inv')), 'append-only', 'B80: invoice lines are append-only');
-- aging moves with time (fixture: due date in the past)
create temp table _due as select due_on from public.merchant_invoices where id = t.id('inv');
alter table public.merchant_invoices disable trigger merchant_invoice_guard;
update public.merchant_invoices set due_on = current_date - 40 where id = t.id('inv');
alter table public.merchant_invoices enable trigger merchant_invoice_guard;
select t.ok((select aging_bucket = '31-60' and days_past_due = 40 from public.merchant_receivables where invoice_id = t.id('inv')), 'B80: 40 days past due ages into 31-60');
-- visibility
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 1 from public.merchant_invoices), 'B80: the merchant owner sees its invoice');
select t.ok((select count(*) = 3 from public.merchant_invoice_lines), 'B80: and its lines');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.ok((select count(*) = 0 from public.merchant_invoices), 'B80: a merchant dispatcher does not see invoices');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.merchant_invoices) and (select count(*) = 0 from public.merchant_receivables), 'B80: another merchant sees nothing');
select t.throws($$select public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000b', current_date - 1, current_date, 15)$$, 'finance only', 'B80: a merchant cannot issue invoices');
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
select t.throws(format($$select public.void_merchant_invoice(%L, 'x')$$, t.id('inv')), 'void reason is required', 'B80: voiding needs a reason');
select public.void_merchant_invoice(t.id('inv'), 'issued to the wrong contact');
select t.ok((select status = 'void' and total_cents = 3000 from public.merchant_invoices where id = t.id('inv')) and
  (select outstanding_cents = 0 and aging_bucket = 'void' from public.merchant_receivables where invoice_id = t.id('inv')), 'B80: a void keeps the amounts and leaves nothing outstanding');
select t.throws(format($$select public.void_merchant_invoice(%L, 'again please')$$, t.id('inv')), 'only issued', 'B80: a voided invoice cannot be voided again');

------------------------------------------------------------------------------ fleet payable and fleet payouts
insert into ids select 'batch', public.run_settlement_batch(current_date, current_date);
select t.ok((select coalesce(sum(amount_cents), 0) = 0 from public.journal_lines where account_code = '2000' and courier_user_id = '00000000-0000-0000-0000-0000000000e2'),
  'B80: the fleet driver''s courier payable is reclassified to zero');
select t.ok((select -sum(amount_cents) = 1800 from public.journal_lines where account_code = '2100' and organization_id = '10000000-0000-0000-0000-00000000000f'),
  'B80: the fleet partner payable holds the driver''s 1800');
select t.ok((select count(*) = 1 from public.journal_entries where kind = 'fleet_reclass' and settlement_batch_id = t.id('batch')), 'B80: one balanced reclass entry per fleet driver');
select t.ok((select count(*) = 0 from public.payout_instructions where courier_user_id = '00000000-0000-0000-0000-0000000000e2'), 'B80: no payout instruction to the fleet driver personally');
select t.ok((select count(*) = 1 from public.payout_instructions where courier_user_id = '00000000-0000-0000-0000-0000000000e1' and amount_cents = 1500), 'B80: the independent courier still gets an instruction of 1500');
insert into ids select 'fp', id from public.payout_instructions where payee_organization_id = '10000000-0000-0000-0000-00000000000f';
select t.ok((select amount_cents = 1800 and status = 'ELIGIBLE' and payable_account = '2100' and courier_user_id is null from public.payout_instructions where id = t.id('fp')),
  'B80: a verified fleet gets one eligible instruction from 2100');
select t.ok((select totals->>'fleet_payout_instructions' = '1' and totals->>'fleet_reclassified_drivers' = '1' from public.settlement_batches where id = t.id('batch')), 'B80: batch totals report fleet payouts');
select t.ok((select courier_name = 'fleet: Mission Fleet' from public.finance_payout_queue() where id = t.id('fp')), 'B80: the payout queue names the fleet payee');
select t.as_service();
select t.throws($$insert into public.payout_instructions (courier_user_id, payee_organization_id, amount_cents, provider, idempotency_key, payable_account)
  values ('00000000-0000-0000-0000-0000000000e1', '10000000-0000-0000-0000-00000000000f', 100, 'simulated', 'b80-both', '2100')$$, 'payout_one_payee', 'B80: an instruction has exactly one payee');
select t.throws($$select app_private.fleet_payout_instruction('10000000-0000-0000-0000-00000000000f', 1, null, 'b80-over')$$, 'exceeds unpaid fleet balance', 'B80: cannot instruct more than the fleet is owed');
-- an unverified fleet is held, and released only once verified
update public.organizations set verification_status = 'pending' where id = '10000000-0000-0000-0000-00000000000f';
select app_private.post_entry('b80-fx-pay-e2b', 'courier_accrual', null, 'route pay e2 day 2', jsonb_build_array(
  jsonb_build_object('account','5000','amount_cents',700),
  jsonb_build_object('account','2000','amount_cents',-700,'courier_user_id','00000000-0000-0000-0000-0000000000e2')));
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
insert into ids select 'batch2', public.run_settlement_batch(current_date - 1, current_date - 1);
insert into ids select 'fp2', id from public.payout_instructions where payee_organization_id = '10000000-0000-0000-0000-00000000000f' and settlement_batch_id = t.id('batch2');
select t.ok((select amount_cents = 700 and status = 'HELD' and hold_reason = 'fleet organization not verified' from public.payout_instructions where id = t.id('fp2')), 'B80: unverified fleet payout is held');
select t.throws(format($$select public.release_payout_hold(%L)$$, t.id('fp2')), 'not verified', 'B80: the hold cannot be released before verification');
select t.as_service();
update public.organizations set verification_status = 'verified' where id = '10000000-0000-0000-0000-00000000000f';
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
select public.release_payout_hold(t.id('fp2'));
select t.ok((select status = 'ELIGIBLE' from public.payout_instructions where id = t.id('fp2')), 'B80: verified fleet hold released');
-- approve -> provider events -> PAID posts against 2100 for the fleet
select public.approve_payout(t.id('fp'));
select t.as_service();
select public.apply_payout_event(t.id('fp'), 'SUBMITTED', 'sim_fp_submit');
select public.apply_payout_event(t.id('fp'), 'PAID', 'sim_fp_paid');
select t.ok((select -sum(amount_cents) = 700 from public.journal_lines where account_code = '2100' and organization_id = '10000000-0000-0000-0000-00000000000f'),
  'B80: paying the fleet clears 1800 of 2500 owed (700 left)');
select t.ok((select count(*) = 1 from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.idempotency_key = 'payout_instruction:' || t.id('fp')
  and l.account_code = '2100' and l.amount_cents = 1800 and l.organization_id = '10000000-0000-0000-0000-00000000000f'), 'B80: the payout entry debits the fleet payable');
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
select t.ok((public.reconcile_settlement_batch(t.id('batch'))->>'fleet_partners_overpaid') = '0', 'B80: batch reconciliation reports no fleet partner overpaid');
-- fleet statement
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.ok((select (s->>'accrued_cents')::int = 2500 and (s->>'paid_cents')::int = 1800 and (s->>'closing_owed_cents')::int = 700
  and jsonb_array_length(s->'drivers') = 1 and jsonb_array_length(s->'payouts') = 2
  from (select public.fleet_statement('10000000-0000-0000-0000-00000000000f', current_date - 7, current_date) s) x), 'B80: fleet statement: earned 2500, paid 1800, owed 700, 2 payouts');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.throws($$select public.fleet_statement('10000000-0000-0000-0000-00000000000f', current_date - 7, current_date)$$, 'fleet owners', 'B80: a fleet driver cannot read the fleet statement');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.fleet_statement('10000000-0000-0000-0000-00000000000f', current_date - 7, current_date)$$, 'fleet owners', 'B80: a merchant cannot read a fleet statement');

------------------------------------------------------------------------------ provider pull reconciliation
select t.as_service();
insert into public.payment_intents (id, organization_id, provider, amount_cents, idempotency_key)
values ('30000000-0000-0000-0000-0000000000b8', '10000000-0000-0000-0000-00000000000a', 'simulated', 2500, 'b80-pi');
-- the provider's record: auth (delivered), capture twice (double capture), refund never delivered, plus one delivered with another amount
select public.sim_provider_record(jsonb_build_object('id','b80_auth','type','payment.authorized','intent_id','30000000-0000-0000-0000-0000000000b8','to','AUTHORIZED','amount_cents',2500,'created_at', now() - interval '5 hours'));
select public.sim_provider_record(jsonb_build_object('id','b80_cap','type','payment.captured','intent_id','30000000-0000-0000-0000-0000000000b8','to','CAPTURED','amount_cents',2500,'created_at', now() - interval '4 hours'));
select public.sim_provider_record(jsonb_build_object('id','b80_cap_dup','type','payment.captured','intent_id','30000000-0000-0000-0000-0000000000b8','to','CAPTURED','amount_cents',2500,'created_at', now() - interval '4 hours' + interval '1 second'));
select public.sim_provider_record(jsonb_build_object('id','b80_refund','type','payment.refunded','intent_id','30000000-0000-0000-0000-0000000000b8','to','PARTIALLY_REFUNDED','amount_cents',500,'created_at', now() - interval '3 hours'));
select public.sim_provider_record(jsonb_build_object('id','b80_recent','type','payment.refunded','intent_id','30000000-0000-0000-0000-0000000000b8','to','PARTIALLY_REFUNDED','amount_cents',100,'created_at', now() - interval '5 minutes'));
select t.throws($$select public.sim_provider_record('{"id":"b80_eur","type":"payment.captured","intent_id":"30000000-0000-0000-0000-0000000000b8","to":"CAPTURED","currency":"EUR"}')$$, 'currency EUR is not supported', 'B80: unsupported currency fails explicitly');
-- what we received: auth on time, capture 2 hours late and with a different amount reported
select public.receive_provider_event('{"id":"b80_auth","type":"payment.authorized","intent_id":"30000000-0000-0000-0000-0000000000b8","to":"AUTHORIZED","amount_cents":2500}');
select public.receive_provider_event('{"id":"b80_cap","type":"payment.captured","intent_id":"30000000-0000-0000-0000-0000000000b8","to":"CAPTURED","amount_cents":2400}');
update public.provider_event_inbox set received_at = now() - interval '5 hours' where provider_event_id = 'b80_auth';   -- fixture: delivery times
select t.ok((select jsonb_array_length(public.sim_provider_transactions(now() - interval '1 day', now())) = 5), 'B80: the provider list returns its 5 transactions');
insert into ids select 'run', (public.reconcile_provider_transactions('simulated', now() - interval '1 day', now(), public.sim_provider_transactions(now() - interval '1 day', now()), 'manual')->>'run')::uuid;
select t.ok((select pulled = 5 and matched = 1 and in_flight = 1 and findings = 3 from public.provider_reconciliation_runs where id = t.id('run')), 'B80: 5 pulled, 1 matched, 1 in flight, 3 findings');
select t.ok((select kind = 'missing' from public.provider_reconciliation_findings where provider_txn_id = 'b80_refund'), 'B80: an undelivered refund is missing');
select t.ok((select kind = 'duplicate' from public.provider_reconciliation_findings where provider_txn_id = 'b80_cap_dup'), 'B80: a double capture is a duplicate');
select t.ok((select kind = 'mismatched' and (expected->>'amount_cents')::int = 2500 and (actual->>'amount_cents')::int = 2400 from public.provider_reconciliation_findings where provider_txn_id = 'b80_cap'), 'B80: a different amount is mismatched');
select t.ok((select count(*) = 0 from public.provider_reconciliation_findings where provider_txn_id = 'b80_recent'), 'B80: a transaction inside the delivery allowance is not a finding');
-- delayed: the provider sent it at t, we received it 3 hours later
select public.sim_provider_record(jsonb_build_object('id','b80_late','type','payout.submitted','payout_id', t.id('fp2'),'to','SUBMITTED','created_at', now() - interval '6 hours'));
select public.receive_provider_event(jsonb_build_object('id','b80_late','type','payout.submitted','payout_id', t.id('fp2'),'to','SUBMITTED'));
update public.provider_event_inbox set received_at = now() - interval '3 hours' where provider_event_id = 'b80_late';
select public.reconcile_provider_transactions('simulated', now() - interval '1 day', now(), public.sim_provider_transactions(now() - interval '1 day', now()), 'manual');
select t.ok((select kind = 'delayed' and (actual->>'minutes_late')::int = 180 from public.provider_reconciliation_findings where provider_txn_id = 'b80_late'), 'B80: a webhook 3 hours late is delayed');
select t.ok((select count(*) = 4 from public.provider_reconciliation_findings), 'B80: re-running does not duplicate findings');
select t.ok((select status = 'CAPTURED' and captured_cents = 2400 and refunded_cents = 0 from public.payment_intents where id = '30000000-0000-0000-0000-0000000000b8'), 'B80: reconciliation never changes payment state');
select t.ok((select count(*) >= 1 from app_private.outbox where topic = 'finance.provider_recon_findings'), 'B80: findings emit a finance event');
select t.ok((select count(*) = 4 from app_private.intervention_candidates() where source = 'provider_recon'), 'B80: each open finding is a finance intervention');
select t.throws($$select public.reconcile_provider_transactions('stripe', now() - interval '1 day', now(), '[]', 'manual')$$, 'not integrated (BLK-003)', 'B80: an unintegrated provider fails explicitly');
select t.throws($$select public.reconcile_provider_transactions('simulated', now() - interval '1 day', now(), '[{"id":"x1","type":"payment.captured","intent_id":"30000000-0000-0000-0000-0000000000b8","currency":"GBP","created_at":"2026-01-01T00:00:00Z"}]', 'manual')$$, 'currency GBP is not supported', 'B80: an unsupported currency in the provider list fails explicitly');
-- access
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.reconcile_provider_transactions('simulated', now() - interval '1 day', now(), '[]', 'manual')$$, 'finance only', 'B80: a merchant cannot run reconciliation');
select t.ok((select count(*) = 0 from public.provider_reconciliation_findings), 'B80: a merchant cannot read findings');
select t.throws($$select public.sim_provider_transactions(now() - interval '1 day', now())$$, 'permission denied', 'B80: the simulated provider ledger is service-only');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws(format($$select public.resolve_provider_finding(%s, 'ok')$$, (select id from public.provider_reconciliation_findings where provider_txn_id = 'b80_refund')), 'resolution note', 'B80: resolving needs a note');
select public.resolve_provider_finding((select id from public.provider_reconciliation_findings where provider_txn_id = 'b80_refund'), 'refund confirmed with provider; replayed');
select t.as_service();
select t.ok((select count(*) = 3 from app_private.intervention_candidates() where source = 'provider_recon'), 'B80: a resolved finding leaves the intervention queue');
-- scheduler: due once per local day after 06:00 Chicago; failures retry then dead-letter
select t.ok((public.provider_recon_due('2026-03-10 10:30+00')->>'due')::boolean is false, 'B80: not due before 06:00 America/Chicago (05:30 CDT)');
select t.ok((select (d->>'due')::boolean and d->>'run_key' = '2026-03-10' from (select public.provider_recon_due('2026-03-10 12:30+00') d) x), 'B80: due after 06:00 local, keyed by the local day');
select public.reconcile_provider_transactions('simulated', '2026-03-08 12:30+00', '2026-03-10 12:30+00', '[]', 'scheduled', '2026-03-10');
select t.ok((public.provider_recon_due('2026-03-10 18:00+00')->>'due')::boolean is false, 'B80: not due again the same day once succeeded');
select public.provider_recon_failed('2026-03-11', 'provider timeout', '2026-03-11 12:00+00');
select t.ok((public.provider_recon_due('2026-03-11 12:01+00')->>'due')::boolean is false and (public.provider_recon_due('2026-03-11 12:05+00')->>'due')::boolean, 'B80: a failed run retries after its backoff');
select public.provider_recon_failed('2026-03-11', 'provider timeout', '2026-03-11 12:05+00'), public.provider_recon_failed('2026-03-11', 'provider timeout', '2026-03-11 12:10+00'),
       public.provider_recon_failed('2026-03-11', 'provider timeout', '2026-03-11 12:30+00');
select t.ok(public.provider_recon_failed('2026-03-11', 'provider timeout', '2026-03-11 13:00+00') = 'dead', 'B80: five failures dead-letter the run');
select t.ok((select count(*) = 1 from app_private.intervention_candidates() where source = 'scheduler' and entity_id = 'provider_reconciliation:2026-03-11'), 'B80: a dead reconciliation run is a finance intervention');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws($$select public.provider_recon_due(now())$$, 'permission denied', 'B80: the scheduler is service-only');
-- invoice document access
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select d->'invoice'->>'merchant' = 'Alamo Florist' and jsonb_array_length(d->'lines') = 3 from (select public.merchant_invoice_document(t.id('inv')) d) x), 'B80: the merchant owner gets its invoice document');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.merchant_invoice_document(%L)$$, t.id('inv')), 'invoice not found', 'B80: another merchant gets not found');
select t.throws($$select public.merchant_invoice_document(gen_random_uuid())$$, 'invoice not found', 'B80: an unknown invoice is the same not found');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select public.merchant_invoice_document(%L)$$, t.id('inv')), 'invoice not found', 'B80: a merchant dispatcher gets not found');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select d->'invoice'->>'status' = 'void' from (select public.merchant_invoice_document(t.id('inv')) d) x), 'B80: platform finance reads any invoice document');
-- courier payable statement (own only); a fleet driver sees pay routed to the fleet
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select (s->>'route_pay_cents')::int = 2500 and (s->>'owed_to_fleet_cents')::int = 2500 and (s->>'balance_owed_cents')::int = 0
  and s->>'fleet_organization_id' = '10000000-0000-0000-0000-00000000000f' and s->>'note' like '%fleet partner%'
  from (select public.my_courier_statement(current_date - 7, current_date) s) x), 'B80: fleet driver statement: 2500 earned, all paid to the fleet, nothing owed personally');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select (s->>'route_pay_cents')::int = 1500 and (s->>'balance_owed_cents')::int = 1500 and (s->>'owed_to_fleet_cents')::int = 0
  and jsonb_array_length(s->'payouts') = 1 and s->>'fleet_organization_id' is null
  from (select public.my_courier_statement(current_date - 7, current_date) s) x), 'B80: independent courier statement: 1500 owed, one held payout');
select t.as_user(null);
select t.throws($$select public.my_courier_statement(current_date - 7, current_date)$$, 'permission denied', 'B80: anon has no statement');
-- WF16 invoice step: the invoiced orders carry the invoice on their workflow (orders exercised in the integration test)
select t.as_service();
select t.ok((select st.automation from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
  where d.code = 'WF16' and d.status = 'active' and st.step_key = 'invoice') = 'ASSISTED', 'B80: WF16 invoice step is implemented (ASSISTED)');
-- the intervention queue opens them (exercises refresh_interventions, not only the candidate view)
select t.as_service();
select public.refresh_interventions();
select t.ok((select count(*) = 3 from public.interventions where source = 'provider_recon' and status <> 'resolved' and owner_role = 'finance'), 'B80: refresh opens one finance intervention per open finding');
select t.ok((select count(*) = 1 from public.interventions where source = 'scheduler' and entity_id = 'provider_reconciliation:2026-03-11'), 'B80: refresh opens the dead-lettered reconciliation run (scheduler source admitted)');
-- finance merchant directory (names for invoicing without opening organizations)
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select array_agg(name order by name) = array['Alamo Florist','Pearl Bakery'] from public.finance_merchant_directory()), 'B80: finance lists merchants to invoice');
select t.ok((select count(*) = 0 from public.organizations where kind = 'merchant'), 'B80: finance still cannot read the organizations table');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select * from public.finance_merchant_directory()$$, 'finance only', 'B80: a merchant cannot list merchants');
-- WF05 records the fleet payout on the fleet's onboarding workflow (signalled by the batch's fleet instruction)
select t.as_service();
select t.ok((select count(*) >= 1 from public.workflow_step_runs s join public.workflow_instances w on w.id = s.instance_id
  where w.definition_code = 'WF05' and w.aggregate_id = '10000000-0000-0000-0000-00000000000f' and s.step_key = 'statement'), 'B80: WF05 records the fleet payout instruction step');
select t.ok((select st.automation from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
  where d.code = 'WF05' and d.status = 'active' and st.step_key = 'statement') = 'AUTOMATED_LOCAL', 'B80: WF05 statement step is no longer NOT_IMPLEMENTED');
