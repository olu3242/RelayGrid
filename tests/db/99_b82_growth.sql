-- B82: legacy merchant evidence + lifecycle readout (L27), contract pause in recurring fulfillment, WF22 document expiry,
-- customer support requests. Everything human-entered stays human-entered; every message is captured, never sent.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v text); grant all on ids to public;
create function t.wf22(u text) returns text[] language sql security definer as $$
  select array_agg(r.step_key order by r.id) from public.workflow_step_runs r join public.workflow_instances w on w.id = r.instance_id
   where w.definition_code = 'WF22' and w.aggregate_id = u $$;
create function t.wf22_status(u text) returns text language sql security definer as $$
  select coalesce(outcome, 'open') from public.workflow_instances where definition_code = 'WF22' and aggregate_id = u order by started_at desc limit 1 $$;
grant execute on function t.wf22(text), t.wf22_status(text) to public;

------------------------------------------------------------------ 1. legacy merchant evidence (L27)
select t.as_service();
select public.submit_merchant_interest('{"business_name":"Legacy Pearl Bakery","contact_email":"legacy.pearl@example.test","consent_to_contact":true,"postal_code":"78215","est_daily_orders":6,"category":"bakery"}');
insert into ids select 'p', id from public.merchant_prospects where contact_email = 'legacy.pearl@example.test';
select public.submit_merchant_interest('{"business_name":"Unconverted Lead","contact_email":"unconverted@example.test","consent_to_contact":true,"postal_code":"78215","est_daily_orders":3,"category":"bakery"}');
insert into ids select 'u', id from public.merchant_prospects where contact_email = 'unconverted@example.test';
-- converted the pre-B67 way: won with an organization, no price or commitment evidence
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.advance_prospect((select v::uuid from ids where k = 'p'), 'won', 'converted before evidence gates', '10000000-0000-0000-0000-00000000000b');
select t.ok((select pipeline_stage = 'ONBOARDING' from public.merchant_prospects where id = (select v::uuid from ids where k = 'p')), 'B82: a legacy merchant without evidence sits in ONBOARDING (L27)');
select t.ok((select (merchant_activation_eligibility((select v::uuid from ids where k = 'p')) -> 'missing') ?& array['price_accepted','pilot_committed']), 'B82: activation names the missing commercial evidence');

select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2026-06-01","source_document":"notes-2026-06","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'p')), 'platform owner or admin', 'B82: dispatchers cannot enter commercial evidence');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal1"}');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2026-06-01","source_document":"notes-2026-06","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'p')), '', 'B82: legacy evidence needs a privileged (MFA) session');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2026-06-01","source_document":"notes","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'u')), 'only for merchants already converted', 'B82: unconverted prospects use the normal evidence steps');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'PRICE_ACCEPTED', '{"occurred_on":"2026-06-01","source_document":"email","price_cents":900,"accepted_by":"Owner"}')$$,
  (select v from ids where k = 'p')), 'record INTERESTED evidence first', 'B82: evidence is recorded in order');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"source_document":"notes-2026-06","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'p')), 'occurred_on', 'B82: the date it happened is required');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2099-01-01","source_document":"notes-2026-06","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'p')), 'occurred_on', 'B82: evidence cannot be dated in the future');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2026-06-01","notes":"walk-in interview about weekday cake deliveries"}')$$,
  (select v from ids where k = 'p')), 'source_document', 'B82: the source document is required');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'INTERVIEWED', '{"occurred_on":"2026-06-01","source_document":"notes","notes":"short"}')$$,
  (select v from ids where k = 'p')), 'evidence required for INTERVIEWED', 'B82: the same evidence rules as live recording apply');
select public.record_legacy_merchant_evidence((select v::uuid from ids where k = 'p'), 'INTERVIEWED', '{"occurred_on":"2026-06-01","source_document":"founder notebook p.12","notes":"walk-in interview about weekday cake deliveries"}');
select public.record_legacy_merchant_evidence((select v::uuid from ids where k = 'p'), 'INTERESTED', '{"occurred_on":"2026-06-03","source_document":"founder notebook p.13","stated_need":"two downtown drops a day"}');
select public.record_legacy_merchant_evidence((select v::uuid from ids where k = 'p'), 'PRICE_ACCEPTED', '{"occurred_on":"2026-06-10","source_document":"email 2026-06-10","price_cents":950,"accepted_by":"Owner (synthetic)"}');
select public.record_legacy_merchant_evidence((select v::uuid from ids where k = 'p'), 'PILOT_COMMITTED', '{"occurred_on":"2026-06-20","source_document":"signed pilot letter","signed_ref":"PL-0007","committed_by":"Owner (synthetic)"}');
select t.throws(format($$select public.record_legacy_merchant_evidence(%L, 'PILOT_COMMITTED', '{"occurred_on":"2026-06-20","source_document":"again","signed_ref":"PL-0007","committed_by":"Owner"}')$$,
  (select v from ids where k = 'p')), 'already recorded', 'B82: evidence is entered once');
select t.as_service();
select t.ok((select validation_stage = 'PILOT_COMMITTED' and (validation_evidence #>> '{PRICE_ACCEPTED,legacy}')::boolean
  and validation_evidence #>> '{PILOT_COMMITTED,source_document}' = 'signed pilot letter' and validation_evidence #>> '{PILOT_COMMITTED,recorded_by}' = '00000000-0000-0000-0000-0000000000f1'
  from public.merchant_prospects where id = (select v::uuid from ids where k = 'p')), 'B82: evidence is stored as legacy, with its source and who entered it');
select t.ok((select count(*) = 4 from public.audit_events where action = 'prospect.legacy_evidence' and entity_id = (select v from ids where k = 'p')), 'B82: each legacy entry is audited');
select t.ok((select not (public.merchant_activation_eligibility((select v::uuid from ids where k = 'p')) -> 'missing') ?| array['price_accepted','pilot_committed']),
  'B82: legacy evidence satisfies the commercial activation gates');

-- lifecycle readout
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.merchant_lifecycle_board()), 'B82: merchants cannot read the lifecycle board');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
create temp table lb as select * from public.merchant_lifecycle_board() where prospect_id = (select v::uuid from ids where k = 'p'); grant all on lb to public;
select t.ok((select jsonb_array_length(steps) = 9 and (select array_agg(x->>'step') from jsonb_array_elements(steps) x)
  = array['interest','qualification','pricing','commitment','onboarding','first_delivery','recurring','statement','retention'] from lb), 'B82: nine lifecycle steps in order');
select t.ok((select (steps -> 2 ->> 'status') = 'done' and (steps -> 2 ->> 'legacy')::boolean and (steps -> 3 ->> 'status') = 'done' and legacy_evidence from lb),
  'B82: pricing and commitment are done and marked legacy');
select t.ok((select organization_id = '10000000-0000-0000-0000-00000000000b' and next_step is not null from lb), 'B82: the board names the next step');

------------------------------------------------------------------ 2. contract pause in recurring fulfillment
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('rs', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'B82 daily run',
  t.order_payload() - 'merchant_reference', array[0,1,2,3,4,5,6], '09:00', '11:00', '2027-01-01', '2027-12-31', true));
insert into ids values ('cp', public.pause_merchant_contract('10000000-0000-0000-0000-00000000000a', '2027-02-01', '2027-02-07', 'contract renegotiation'));
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws($$select public.pause_merchant_contract('10000000-0000-0000-0000-00000000000a', '2027-02-01', null, 'not my merchant')$$, 'owner/admin only', 'B82: another merchant cannot pause this contract');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.pause_merchant_contract('10000000-0000-0000-0000-00000000000a', '2027-02-10', '2027-02-09', 'backwards range')$$, 'end on or after', 'B82: a pause range must be valid');
select t.throws($$select public.pause_merchant_contract('10000000-0000-0000-0000-00000000000a', '2027-02-10', null, 'no')$$, 'reason', 'B82: a pause needs a reason');
select t.as_service();
select public.generate_recurring_orders('2027-02-03'), public.generate_recurring_orders('2027-02-08');
select t.ok((select outcome = 'skipped_contract_paused' and detail = 'contract renegotiation' and order_id is null from public.recurring_generation_log
  where schedule_id = (select v::uuid from ids where k = 'rs') and on_date = '2027-02-03'), 'B82: a paused contract skips the date and records why');
select t.ok((select outcome = 'created' from public.recurring_generation_log where schedule_id = (select v::uuid from ids where k = 'rs') and on_date = '2027-02-08'),
  'B82: generation resumes after the contract pause');
select t.ok(public.generate_recurring_orders('2027-02-03') = 0 and (select count(*) = 1 from public.recurring_generation_log
  where schedule_id = (select v::uuid from ids where k = 'rs') and on_date = '2027-02-03'), 'B82: a re-run does not duplicate or overwrite the skipped date');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.end_merchant_contract_pause((select v::uuid from ids where k = 'cp'));
select t.as_service();
select public.generate_recurring_orders('2027-02-05');
select t.ok((select outcome = 'created' from public.recurring_generation_log where schedule_id = (select v::uuid from ids where k = 'rs') and on_date = '2027-02-05'),
  'B82: an ended pause no longer skips dates');
select t.ok((select count(*) = 2 from public.audit_events where action in ('merchant_contract.paused','merchant_contract.resumed')), 'B82: pause and resume are audited');
-- DST edge: a window inside the spring-forward gap resolves forward, consistently, once
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('rn', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'B82 early run',
  t.order_payload() - 'merchant_reference', array[0], '02:15', '04:00', '2027-03-14', '2027-03-14', true));
select t.as_service();
select public.generate_recurring_orders('2027-03-14'), public.generate_recurring_orders('2027-03-14');
select t.ok((select count(*) = 1 and min(o.window_start) = '2027-03-14 08:15:00+00' from public.recurring_generation_log l join public.delivery_orders o on o.id = l.order_id
  where l.schedule_id = (select v::uuid from ids where k = 'rn')), 'B82: 02:15 on the spring-forward day (nonexistent) becomes 03:15 CDT, once');

------------------------------------------------------------------ 3. WF22 document expiry
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4120,"home_lng":-98.4940}');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4300,"home_lng":-98.4900}');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1', 'verified', 'verified', (now() at time zone 'America/Chicago')::date + 10, 'synthetic');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2', 'verified', 'verified', (now() at time zone 'America/Chicago')::date + 20, 'synthetic');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'B82 fixture: active courier');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws($$select public.document_expiry_sweep()$$, '', 'B82: couriers cannot run the expiry sweep');
select t.as_service();
create temp table s1 as select public.document_expiry_sweep(now()) d; grant all on s1 to public;
select t.ok((select (d->>'reminders')::int >= 2 from s1), 'B82: the sweep captures reminders');
select t.ok((select kind = 'reminder_14' from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e1'), 'B82: 10 days out -> the 14-day reminder only');
select t.ok((select kind = 'reminder_30' from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e2'), 'B82: 20 days out -> the 30-day reminder');
select t.ok((select count(*) = 2 and bool_and(status in ('captured','suppressed')) from public.notifications where dedupe_key like 'doc-expiry:00000000-0000-0000-0000-0000000000e1:%'),
  'B82: one in-app and one email intent, captured (never sent)');
select t.ok((select count(*) = 0 from public.notification_deliveries d join public.notifications n on n.id = d.notification_id
  where n.dedupe_key like 'doc-expiry:%' and d.outcome not in ('delivered_in_app','blocked_external_disabled')), 'B82: nothing is delivered outside the app');
select public.document_expiry_sweep(now());
select t.ok((select count(*) = 1 from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e1'), 'B82: a re-run sends nothing new');
select t.ok(t.wf22('00000000-0000-0000-0000-0000000000e1') @> array['threshold','renewal_intent'] and not t.wf22('00000000-0000-0000-0000-0000000000e1') @> array['eligibility_review'],
  'B82: WF22 opens with the threshold and renewal intent');
select public.document_expiry_sweep(now() + interval '5 days');
select t.ok((select count(*) = 1 from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e1' and kind = 'reminder_7'), 'B82: 5 days out -> the 7-day reminder');
select t.ok(t.wf22('00000000-0000-0000-0000-0000000000e1') @> array['eligibility_review'], 'B82: the 7-day reminder opens the eligibility review');
select public.document_expiry_sweep(now() + interval '11 days');
select t.ok((select document_status = 'expired' from public.courier_profiles where user_id = '00000000-0000-0000-0000-0000000000e1'), 'B82: past the date the courier is restricted automatically');
select t.ok((select count(*) = 1 from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e1' and kind = 'restricted'), 'B82: the restriction is recorded once');
select t.ok((select count(*) = 1 from public.audit_events where action = 'courier.documents_expired_auto' and entity_id = '00000000-0000-0000-0000-0000000000e1'), 'B82: the restriction is audited');
select t.ok(t.wf22('00000000-0000-0000-0000-0000000000e1') @> array['documents_expired','restriction'], 'B82: WF22 records expiry and restriction');
select t.ok((select status = 'captured' from public.notifications where dedupe_key like 'doc-restricted:00000000-0000-0000-0000-0000000000e1:%'), 'B82: the courier is told in-app');
select public.document_expiry_sweep(now() + interval '12 days');
select t.ok((select count(*) = 1 from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e1' and kind = 'restricted'), 'B82: an expired courier is not restricted twice');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1', 'verified', 'verified', (now() at time zone 'America/Chicago')::date + 365, 'synthetic');
select t.as_service();
select t.ok(t.wf22_status('00000000-0000-0000-0000-0000000000e1') = 'reinstated', 'B82: verified renewal after expiry reinstates (WF22 terminal)');
-- renewal before the date closes WF22 as renewed
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2', 'verified', 'verified', (now() at time zone 'America/Chicago')::date + 400, 'synthetic');
select t.ok(t.wf22_status('00000000-0000-0000-0000-0000000000e2') = 'renewed', 'B82: a verified renewal before expiry closes WF22 as renewed');
select t.as_service();
select t.ok((select count(*) = 1 from public.document_expiry_events where courier_user_id = '00000000-0000-0000-0000-0000000000e2' and kind = 'renewed'), 'B82: the renewal is recorded');
select t.ok((select active_definition_version >= 2 from (select max(version) filter (where status = 'active') active_definition_version from public.workflow_definitions where code = 'WF22') x),
  'B82: WF22 v2 is active');
select t.ok((select count(*) = 0 from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
  where d.code = 'WF22' and d.status = 'active' and st.automation = 'NOT_IMPLEMENTED'), 'B82: WF22 has no NOT_IMPLEMENTED step');
-- review intervention: a courier expiring within 7 days, not yet renewed
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2', 'verified', 'verified', (now() at time zone 'America/Chicago')::date + 3, 'synthetic');
select t.as_service();
select t.ok((select count(*) = 1 from app_private.intervention_candidates() where source = 'courier_documents' and entity_id = '00000000-0000-0000-0000-0000000000e2'),
  'B82: documents expiring within 7 days are an ops intervention');

------------------------------------------------------------------ 4. customer support
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids values ('o', public.create_customer_order(t.order_payload('B82-SUP'), 'b82-support-0001'));
insert into ids values ('sr', public.open_support_request((select v::uuid from ids where k = 'o'), 'delivery_status', 'When will my package arrive today?'));
select t.throws($$select public.open_support_request(null, 'other', 'short')$$, '10 to 2000', 'B82: a request needs a description');
select t.throws($$select public.open_support_request(null, 'refund_now', 'please refund me immediately')$$, 'unknown category', 'B82: categories are fixed');
select t.ok((select count(*) = 1 from public.support_requests), 'B82: the requester sees their request');
select t.as_service();
select t.throws(format($$select public.open_support_request(%L, 'other', 'this is not my order at all')$$, (select v from ids where k = 'o')), 'active account', 'B82: anonymous callers cannot open requests');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.open_support_request(%L, 'other', 'this is not my order at all')$$, (select v from ids where k = 'o')), 'order not found', 'B82: nobody opens a request on someone else''s order');
select t.ok((select count(*) = 0 from public.support_requests), 'B82: other merchants cannot read the request');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws(format($$select public.respond_support_request(%L, 'I answered myself')$$, (select v from ids where k = 'sr')), 'support staff only', 'B82: requesters cannot answer');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.respond_support_request((select v::uuid from ids where k = 'sr'), 'Your courier is scheduled between 2 and 4 pm.');
select t.as_service();
select t.ok((select status = 'answered' and responded_by = '00000000-0000-0000-0000-0000000000f2' from public.support_requests where id = (select v::uuid from ids where k = 'sr')), 'B82: the reply is recorded');
select t.ok((select count(*) = 1 and bool_and(channel = 'in_app' and status = 'captured') from public.notifications where source_topic = 'support.responded'), 'B82: the reply reaches the requester in-app only');
select t.ok((select count(*) = 1 from public.audit_events where action = 'support.responded'), 'B82: the reply is audited');
select t.ok((select count(*) = 1 from app_private.outbox where topic = 'support.request_opened'), 'B82: opening a request emits support.request_opened');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select public.close_support_request((select v::uuid from ids where k = 'sr'));
select t.throws(format($$select public.close_support_request(%L)$$, (select v from ids where k = 'sr')), 'already closed', 'B82: a closed request stays closed');
-- SLA: an urgent request past its deadline is an intervention
select t.as_service();
update app_private.settings set value = '{"normal":1440,"urgent":0}' where key = 'support_sla_minutes';
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids values ('su', public.open_support_request((select v::uuid from ids where k = 'o'), 'damage_or_loss', 'The box arrived crushed and wet.'));
select t.as_service();
select t.ok((select priority = 'urgent' from public.support_requests where id = (select v::uuid from ids where k = 'su')), 'B82: damage or loss is urgent');
select t.ok((select count(*) = 1 and bool_and(severity = 'high' and recovery_action = 'respond_support_request') from app_private.intervention_candidates()
  where source = 'support' and entity_id = (select v from ids where k = 'su')), 'B82: an overdue request is a support intervention');
select public.refresh_interventions();
select t.ok((select count(*) = 1 from public.interventions where source = 'support' and status = 'open'), 'B82: refresh_interventions opens it');
