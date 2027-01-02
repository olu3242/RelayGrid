-- B13–B20: simulation runs, agent governance, CRM capture, tracking links, notifications, command center, readiness.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create temp table tok (k text primary key, v text); grant all on tok to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
create function t.tok(k text) returns text language sql as $$ select v from tok where k = $1 $$;

-- B13 simulation runs
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.save_simulation_run('default', '{"seed":42}', '{"monthly":1}', 'sim-v1');
select t.ok((select count(*) from public.simulation_runs) = 1, 'finance stores a labelled simulation run');
select t.throws($$insert into public.simulation_runs (name, config, summary, engine_version) values ('x','{}','{}','v')$$, '42501', 'no direct client writes');
select t.as_service();
select t.throws($$insert into public.simulation_runs (name, config, summary, engine_version, data_label) values ('x','{}','{}','v','recorded')$$,
                '23514', 'simulation runs cannot be labelled as recorded data');
select t.throws($$update public.simulation_runs set name = 'y'$$, 'append-only', 'simulation runs immutable');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.simulation_runs) = 0, 'merchants cannot see platform simulations');

-- B15 agents
select t.as_service();
select t.ok(public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated","action":"message.draft",
  "capability":"propose.message_draft","confidence":0.85,"evidence":["kind late_delivery"],"proposal":{"status":"draft_capture_only"}}') is not null,
  'service records a governed proposal');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated",
  "action":"ledger.transfer","capability":"propose.message_draft","confidence":0.99,"evidence":["x"]}')$$, 'agent_forbidden_actions_denied',
  'forbidden action can never be stored as a proposal');
select t.ok(public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"denied","mode":"simulated",
  "action":"ledger.transfer","capability":"propose.message_draft","confidence":0.99,"evidence":["x"],"denial_reason":"forbidden"}') is not null,
  'forbidden action recorded as denied');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated",
  "action":"x.y","capability":"read.ledger","confidence":0.99,"evidence":["x"]}')$$, 'not granted', 'DB re-checks agent capability');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated",
  "action":"x.y","capability":"propose.message_draft","confidence":0.2,"evidence":["x"]}')$$, 'must be escalated', 'low confidence cannot be stored as proposed');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated",
  "action":"x.y","capability":"propose.message_draft","confidence":0.9,"evidence":[]}')$$, 'agent_proposals_need_evidence', 'proposal needs decision evidence');
insert into ids select 'esc', public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"escalated","mode":"simulated",
  "action":"message.draft","capability":"propose.message_draft","confidence":0.4,"evidence":["ambiguous"]}');
select t.ok(exists (select 1 from app_private.outbox where topic = 'agent.escalated'), 'escalation emits outbox event for humans');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.set_agent_enabled('CLARA', false, 'misbehaving drafts')$$, 'aal2', 'kill switch requires MFA');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_agent_enabled('CLARA', false, 'misbehaving drafts');
select t.as_service();
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"simulated",
  "action":"message.draft","capability":"propose.message_draft","confidence":0.9,"evidence":["x"]}')$$, 'is killed', 'killed agent cannot record proposals');
select t.ok(public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"killed","mode":"simulated","denial_reason":"kill switch engaged"}') is not null,
  'killed run recorded');
select t.ok(exists (select 1 from public.audit_events where action = 'agent.killed'), 'kill switch audited');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.review_agent_run(t.id('esc'), 'rejected', 'tone wrong');
select t.ok((select count(*) from public.agent_runs) = 4, 'platform staff read agent history');
select t.throws($$select public.set_agent_enabled('CLARA', true)$$, 'owner/admin', 'dispatcher cannot toggle agents');
select t.throws(format($$select public.review_agent_run(%L, 'accepted')$$, t.id('esc')), '23505', 'one review per run');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.agent_runs) = 0, 'merchants cannot read agent runs');
select t.throws($$select public.record_agent_run('{}')$$, '42501', 'clients cannot record agent runs');

-- B16 CRM capture
select t.as_user(null);
select t.ok(public.submit_merchant_interest('{"business_name":"Southtown Pharmacy","contact_email":"Owner@SouthtownRx.test","postal_code":"78210",
  "category":"pharmacy","est_daily_orders":"12","consent_to_contact":true}') = 'received', 'anon landing interest captured');
select t.ok(public.submit_merchant_interest('{"business_name":"Southtown Pharmacy","contact_email":"owner@southtownrx.test","consent_to_contact":true}') = 'received',
  'duplicate submission gets the same answer (no enumeration)');
select t.throws($$select public.submit_merchant_interest('{"business_name":"No Consent","contact_email":"a@b.test"}')$$, 'consent', 'consent required');
select t.throws($$select * from public.merchant_prospects$$, '42501', 'anon cannot read prospects');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) from public.merchant_prospects) = 1, 'duplicate lead not created');
insert into ids select 'p1', id from public.merchant_prospects;
select public.advance_prospect(t.id('p1'), 'contacted', 'called');
select t.throws(format($$select public.advance_prospect(%L, 'won')$$, t.id('p1')), 'converted merchant', 'won requires converted org');
select public.advance_prospect(t.id('p1'), 'won', 'signed pilot', '10000000-0000-0000-0000-00000000000a');
select t.ok((select count(*) from public.prospect_activities where prospect_id = t.id('p1') and kind <> 'pipeline_changed') = 3, 'prospect activity trail');
select t.ok((select array_agg(to_stage order by id) from public.prospect_activities where prospect_id = t.id('p1') and kind = 'pipeline_changed') = array['INTEREST_RECEIVED','ONBOARDING'],
  'B67: the derived pipeline trail sits beside the CRM trail (won with an organization but no evidence gates is ONBOARDING, not ACTIVE)');
select t.throws(format($$select public.advance_prospect(%L, 'lead')$$, t.id('p1')), 'closed', 'closed prospect cannot be reopened silently');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.merchant_prospects) = 0, 'merchants cannot read the CRM');
select t.ok((public.merchant_onboarding_status('10000000-0000-0000-0000-00000000000a')->>'organization_verified')::boolean
        and not (public.merchant_onboarding_status('10000000-0000-0000-0000-00000000000a')->>'first_delivery_completed')::boolean,
  'onboarding status computed from records');
select t.throws($$select public.merchant_onboarding_status('10000000-0000-0000-0000-00000000000b')$$, 'not permitted', 'onboarding status tenant-scoped');

-- B17 tracking links
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids values ('o1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('TRK-1'), 'idem-trk-0001'));
insert into tok values ('t1', public.create_tracking_link(t.id('o1'), 48));
select t.ok(length(t.tok('t1')) = 48, 'raw tracking token returned once');
select t.as_service();
select t.ok(not exists (select 1 from app_private.tracking_links where encode(token_hash,'hex') = t.tok('t1')), 'only token hash stored');
-- fixture shortcut (superuser): the full guarded delivery path is exercised in 50_b07_b12_operations
update public.delivery_orders set status = 'delivered' where id = t.id('o1');
insert into public.order_events (order_id, organization_id, from_status, to_status, source) values (t.id('o1'), '10000000-0000-0000-0000-00000000000a', 'in_transit', 'delivered', 'system');
select t.as_user(null);
select t.ok((public.get_tracking(t.tok('t1'))->>'status') = 'delivered', 'anon tracks by token');
-- the reference and the times are generated and contain 555 now and then
select t.ok(not (regexp_replace((public.get_tracking(t.tok('t1')) - 'reference')::text, '\d{4}-\d\d-\d\dT[0-9:.+-]+', '', 'g') ~* '(Main|Broadway|recipient|phone|555)'), 'tracking view exposes no address/recipient PII');
select t.ok(public.get_tracking('deadbeef') is null, 'unknown token returns nothing');
select public.submit_delivery_feedback(t.tok('t1'), 2, 'late');
select t.throws(format($$select public.submit_delivery_feedback(%L, 5)$$, t.tok('t1')), 'already submitted', 'feedback once per order');
select t.throws($$select * from public.delivery_feedback$$, '42501', 'anon cannot read feedback');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.create_tracking_link(%L)$$, t.id('o1')), 'not permitted', 'other merchant cannot mint tracking links');
select t.ok((select count(*) from public.delivery_feedback) = 0, 'other merchant cannot read feedback');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select rating from public.delivery_feedback) = 2, 'merchant reads own feedback');
select t.ok(public.revoke_tracking_links(t.id('o1')) = 1, 'merchant revokes links');
select t.as_user(null);
select t.ok(public.get_tracking(t.tok('t1')) is null, 'revoked link stops working');
select t.as_service(); update app_private.tracking_links set expires_at = created_at - interval '1 second', revoked_at = null;
select t.as_user(null);
select t.ok(public.get_tracking(t.tok('t1')) is null, 'expired link stops working');
select t.as_service();
select t.ok(exists (select 1 from app_private.outbox where topic = 'feedback.negative'), 'negative feedback raises an ops event');

-- customer addresses
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select public.save_customer_address('{"label":"Home","address":"123 Elm Street","postal_code":"78209"}');
select t.ok((select count(*) from public.customer_addresses) = 1, 'customer saves own address');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.customer_addresses) = 0, 'addresses private to their owner');

-- notifications: capture only, prefs respected, no 'sent'
select t.as_service();
update public.profiles set notification_prefs = '{"email": false, "sms": false, "in_app": true}' where id = '00000000-0000-0000-0000-0000000000c1';
select public.capture_notification('{"recipient_user_id":"00000000-0000-0000-0000-0000000000c1","category":"transactional","channel":"email",
  "template":"order.delivered","body":"Delivered","dedupe_key":"n-1"}');
select public.capture_notification('{"recipient_user_id":"00000000-0000-0000-0000-0000000000c1","category":"transactional","channel":"in_app",
  "template":"order.delivered","body":"Delivered","dedupe_key":"n-2"}');
select public.capture_notification('{"recipient_user_id":"00000000-0000-0000-0000-0000000000c1","category":"transactional","channel":"in_app",
  "template":"order.delivered","body":"Delivered","dedupe_key":"n-2"}');
select public.capture_notification('{"category":"marketing_draft","channel":"email","template":"pilot.invite","body":"Draft","dedupe_key":"m-1"}');
select t.ok((select status from public.notifications where dedupe_key = 'n-1') = 'suppressed', 'opt-out suppresses capture');
select t.ok((select count(*) from public.notifications where dedupe_key = 'n-2') = 1, 'notification capture idempotent');
select t.ok((select status from public.notifications where dedupe_key = 'm-1') = 'draft', 'marketing is draft-only');
select t.throws($$insert into public.notifications (category, channel, template, body, status) values ('transactional','email','x','y','sent')$$,
                '23514', 'no sent status exists in the pilot');
update app_private.settings set value = '"live"' where key = 'notifications_mode';
select t.throws($$select public.capture_notification('{"category":"transactional","channel":"email","template":"x","body":"y"}')$$,
                'capture mode', 'capture refuses to run outside capture mode');
update app_private.settings set value = '"capture"' where key = 'notifications_mode';
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok((select count(*) from public.notifications) = 1, 'recipient sees only captured (not suppressed) notifications');

-- B19 founder economics & command center
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.upsert_fixed_cost(null, 'Insurance', 'insurance', 45000); select public.upsert_fixed_cost(null, 'Software', 'software', 3000);
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((public.command_center()#>>'{finance_mtd_cents,fixed_costs_monthly}')::int = 48000, 'command center reads live fixed costs');
select t.ok((public.command_center()#>>'{methodology,source}') like 'live database records only%', 'command center states methodology and source');
select t.ok((public.command_center()#>>'{pipeline,won}')::int = 1, 'command center pipeline from CRM');
select t.ok((public.command_center()#>>'{agents,killed}')::int = 1, 'command center shows killed agents');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.command_center()$$, 'platform staff', 'merchants cannot open command center');
select t.ok((select count(*) from public.fixed_costs) = 0, 'merchants cannot read founder costs');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.upsert_fixed_cost(null, 'x', 'other', 1)$$, 'owner/finance', 'dispatcher cannot edit founder costs');
select t.throws($$select public.set_founder_targets(1, 1)$$, 'owner only', 'dispatcher cannot set founder targets');

-- B20 readiness
select t.as_user('00000000-0000-0000-0000-0000000000f1');
-- B35 appends R31–R50; the B20 set is R01–R30. No item anywhere in the register may start as PASS.
select t.ok((select count(*) from public.readiness_items where code <= 'R30') = 30 and (select count(*) from public.readiness_items where code <= 'R30' and status = 'NOT_TESTED') = 30
  and (select count(*) from public.readiness_items where status = 'PASS') = 0,
  '30 readiness items, none pre-marked PASS');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.set_readiness_status('R04', 'PASS', '')$$, 'readiness_pass_requires_evidence', 'PASS without evidence rejected');
-- B35 tightened PASS: it must also name the environment and commit (set_readiness_status refuses PASS without them; see 98_b35).
select public.record_readiness_evidence('R04', 'PASS', 'CI database job green on PR #2: tenant isolation suite', 'ci:database', 'ci', '76da1e2');
select t.ok((select verified_by from public.readiness_items where code = 'R04') = '00000000-0000-0000-0000-0000000000f1', 'PASS records verifier');
select public.set_readiness_status('R17', 'BLOCKED', 'No background-check provider contracted (NO-GO paid commitments)');
select t.as_service();
select t.throws($$update public.readiness_items set status = 'PASS' where code = 'R01'$$, 'readiness_pass_requires_evidence', 'direct PASS without evidence impossible');
select t.ok(exists (select 1 from public.audit_events where action = 'readiness.updated'), 'readiness changes audited');
