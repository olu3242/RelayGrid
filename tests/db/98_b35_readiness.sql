-- B35 readiness R31–R50, evidence provenance and GO/NO-GO gates (G50: launch stays blocked without mandatory evidence).
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';

select t.ok((select count(*) = 50 from public.readiness_items where code <= 'R50'), 'B35: register holds R01–R50');
select t.ok((select count(*) = 0 from public.readiness_items where status = 'PASS'), 'B35: nothing is pre-marked PASS');
select t.ok((select count(*) = 0 from public.readiness_items where required_environment is null), 'B35: every item names the environment its evidence must come from');
select t.ok((select required_environment = 'production' from public.readiness_items where code = 'R37'), 'B35: merchant commitments need real-world evidence');
select t.ok((select count(*) = 10 from public.readiness_gates), 'B35: ten GO/NO-GO gates');

select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select bool_and(e->>'decision' = 'NO_GO' and not (e->>'eligible')::boolean) from jsonb_array_elements(public.readiness_gate_status()) e),
  'G50: with no recorded evidence every gate is NO_GO and ineligible');
select t.throws($$select public.record_gate_decision('local_development', 'GO', 'all CI suites are green on this commit', 'abcdef1')$$,
  'not eligible', 'G50: GO refused while required items lack PASS evidence');
select t.throws($$select public.record_readiness_evidence('R01', 'PASS', 'grant hygiene assertions pass in the CI database job')$$,
  'PASS needs the environment and the commit SHA', 'B35: PASS without provenance refused');
select t.throws($$select public.set_readiness_status('R01', 'PASS', 'grant hygiene assertions pass in the CI database job')$$,
  'PASS needs the environment and the commit SHA', 'B35: the B20 entry point cannot bypass provenance');
select t.throws($$select public.record_readiness_evidence('R01', 'PASS', 'grant hygiene assertions pass', null, 'ci', 'abcdef1', null, now() + interval '2 years')$$,
  'within 365 days', 'B35: PASS expiry bounded');
select t.throws($$select public.record_readiness_evidence('R02', 'FAIL', 'MFA not enforced on staging')$$,
  'readiness_fail_requires_corrective_action', 'B35: FAIL needs a corrective action');

-- record CI evidence for the local_development items
select public.record_readiness_evidence(c, 'PASS', 'CI database job green: RLS, grant hygiene and isolation suites', 'ci run', 'ci', 'ABCDEF1234', 'CI clean database', null, null)
  from unnest(array['R01','R04','R05','R08','R51','R52']) c;  -- B70: the local gate also requires R51 and R52
select t.ok((select bool_and(verified_by = '00000000-0000-0000-0000-0000000000f1' and commit_sha = 'abcdef1234' and expires_at > now() + interval '89 days')
  from public.readiness_items where code in ('R01','R04','R05','R08')), 'B35: PASS records verifier, commit (normalized) and default 90-day expiry');
select t.ok((select (e->>'eligible')::boolean and e->>'decision' = 'NO_GO' from jsonb_array_elements(public.readiness_gate_status()) e where e->>'code' = 'local_development'),
  'G50: eligibility is computed but never becomes GO without a recorded decision');
select t.throws($$select public.record_gate_decision('local_development', 'GO', 'short')$$, 'written rationale', 'B35: decision needs a rationale');
select t.throws($$select public.record_gate_decision('local_development', 'GO', 'all CI suites are green on this commit')$$, 'names the commit', 'B35: GO names the commit');
select public.record_gate_decision('local_development', 'GO', 'all CI suites are green on this commit', 'abcdef1234');
select t.ok((select decision = 'GO' and decided_by = '00000000-0000-0000-0000-0000000000f1' and snapshot->>'eligible' = 'true' from public.readiness_gate_decisions where gate_code = 'local_development'),
  'B35: GO recorded with decider and evidence snapshot');

-- environment strength: CI evidence does not satisfy a staging item
select public.record_readiness_evidence('R02', 'PASS', 'aal2 enforced in the local database tests', null, 'local', 'abcdef1', null, null, null);
select t.ok((select e->'missing' @> '[{"item":"R02","reason":"evidence from local, needs staging"}]' from jsonb_array_elements(public.readiness_gate_status()) e where e->>'code' = 'hosted_staging'),
  'B35: local evidence never satisfies a hosted item');
-- expiry: an expired PASS stops counting
select t.as_service(null);
update public.readiness_items set expires_at = now() - interval '1 minute' where code = 'R08';
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select e->'missing' @> '[{"item":"R08","reason":"expired"}]' from jsonb_array_elements(public.readiness_gate_status()) e where e->>'code' = 'local_development'),
  'B35: expired evidence stops counting');
-- prerequisites and territory commercialization
select t.throws($$select public.record_gate_decision('uat', 'GO', 'UAT completed by the founder on staging', 'abcdef1')$$, 'prerequisite gate hosted_staging', 'B35: gates are ordered by prerequisite');
select t.throws($$select public.record_gate_decision('territory_commercialization', 'GO', 'expanding to territory partners now', 'abcdef1')$$, 'D-003', 'B35: territory commercialization GO refused');
select public.record_gate_decision('controlled_pilot', 'NO_GO', 'mandatory pilot evidence missing (see snapshot)');
select t.ok((select snapshot->'missing' @> '[{"item":"R50","reason":"not_tested"}]' from public.readiness_gate_decisions where gate_code = 'controlled_pilot'),
  'G50: NO_GO decision records exactly which mandatory items are missing');
select t.as_service(null);
select t.throws($$update public.readiness_gate_decisions set decision = 'GO'$$, 'append-only', 'B35: decisions are append-only');
select t.ok((select count(*) >= 3 from public.audit_events where action in ('readiness.updated','readiness.gate_decided')), 'B35: readiness changes audited');

-- authorization
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.record_readiness_evidence('R30', 'BLOCKED', 'waiting on provider')$$, 'platform owner/admin only', 'B35: dispatchers cannot record readiness');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.readiness_gate_status()$$, 'platform owner/admin only', 'B35: merchants cannot read gates');
select t.ok((select count(*) = 0 from public.readiness_gate_decisions), 'B35: merchants cannot read decisions');

-- B21 gap closure: merchant statements
select t.as_service(null);
create temp table st_o as select id from public.delivery_orders where organization_id = '10000000-0000-0000-0000-00000000000a' limit 1;
grant all on st_o to public;
select app_private.post_entry('stmt-test-0001', 'revenue_recognition', (select id from st_o), 'statement test', jsonb_build_array(
  jsonb_build_object('account', '1100', 'amount_cents', 1874, 'organization_id', '10000000-0000-0000-0000-00000000000a'),
  jsonb_build_object('account', '4000', 'amount_cents', -1874, 'organization_id', '10000000-0000-0000-0000-00000000000a')));
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select (s->>'charges_cents')::int >= 1874 and (s->>'closing_cents')::bigint = (s->>'opening_cents')::bigint + (s->>'charges_cents')::bigint - (s->>'credits_cents')::bigint
  and (s->>'any_simulated')::boolean from public.merchant_statement('10000000-0000-0000-0000-00000000000a', current_date - 30, current_date) s),
  'B21: merchant owner statement balances (opening + charges - credits = closing) and discloses simulated money');
select t.throws($$select public.merchant_statement('10000000-0000-0000-0000-00000000000b', current_date - 30, current_date)$$, 'statements are available', 'B21: no statement for another merchant');
select t.throws($$select public.merchant_statement('10000000-0000-0000-0000-00000000000a', current_date, current_date - 1)$$, 'statement period', 'B21: statement period validated');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select public.merchant_statement('10000000-0000-0000-0000-00000000000a', current_date - 30, current_date)$$, 'statements are available', 'B21: dispatchers do not see statements');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select jsonb_array_length(s->'lines') >= 1 from public.merchant_statement('10000000-0000-0000-0000-00000000000a', current_date - 30, current_date) s), 'B21: platform finance can produce a statement');
