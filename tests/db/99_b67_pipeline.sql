-- B67: merchant pipeline (derived stages, automation chain, activation gates, lifecycle sweep). No outreach.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
create function t.stage(p uuid) returns text language sql security definer as $$ select pipeline_stage from public.merchant_prospects where id = p $$;
create function t.open_task(p uuid, k text) returns boolean language sql security definer as $$
  select exists (select 1 from public.prospect_tasks where prospect_id = p and kind = k and status = 'open') $$;
create function t.task_status(p uuid, k text) returns text language sql security definer as $$
  select status from public.prospect_tasks where prospect_id = p and kind = k order by created_at desc limit 1 $$;
create function t.events(p uuid, s text) returns int language sql security definer as $$
  select count(*)::int from app_private.outbox where topic = 'prospect.pipeline_changed' and aggregate_id = p::text and payload->>'to' = s $$;
grant execute on function t.stage(uuid), t.open_task(uuid, text), t.task_status(uuid, text), t.events(uuid, text) to public;
create function t.assessment() returns jsonb language sql as $$
  select '{"kind":"prospect_pricing_assessment","distanceBasis":"planning_band","distanceSource":"simulated","pricingVersion":"pv","compensationVersion":"cv","bands":[],"recommendation":"discuss_standard_pricing"}'::jsonb $$;
grant execute on function t.assessment() to public;

-- interest: landing-page capture enters INTEREST_RECEIVED and creates the qualification task
select t.as_service();
select public.submit_merchant_interest('{"business_name":"Synthetic Pearl Prospect","contact_email":"pp@example.test","consent_to_contact":true,"postal_code":"78215","est_daily_orders":6,"category":"bakery"}');
insert into ids select 'p', id from public.merchant_prospects where contact_email = 'pp@example.test';
select t.ok(t.stage(t.id('p')) = 'INTEREST_RECEIVED', 'B67: landing interest is INTEREST_RECEIVED');
select t.ok(t.open_task(t.id('p'), 'qualify'), 'B67: interest creates a qualification task');
select t.ok(t.events(t.id('p'), 'INTEREST_RECEIVED') = 1, 'B67: the stage change is an outbox event (worker drafts the follow-up)');
select t.ok((select count(*) = 0 from public.notifications where body ilike '%RelayGrid deliveries%'), 'B67: no notification is created for a prospect');

-- the stage cannot be set directly
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$update public.merchant_prospects set pipeline_stage = 'ACTIVE' where id = %L$$, t.id('p')), '42501', 'B67: clients cannot write prospects');
reset role;
update public.merchant_prospects set pipeline_stage = 'ACTIVE' where id = t.id('p');
select t.ok(t.stage(t.id('p')) = 'INTEREST_RECEIVED', 'B67: even a privileged write cannot set the stage; it is derived');

-- a manual prospect without consent or contact is a plain PROSPECT
select t.as_user('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('m', public.create_prospect('{"business_name":"Synthetic Cold Prospect","postal_code":"78299"}'));
select t.ok(t.stage(t.id('m')) = 'PROSPECT' and not t.open_task(t.id('m'), 'qualify'), 'B67: a cold manual prospect is PROSPECT with no task');

-- qualification: human answers + computed service area and volume
select t.throws(format($$select public.qualify_prospect(%L, '{"decision_maker":true}')$$, t.id('p')), 'answers need', 'B67: qualification needs all answers');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.qualify_prospect(%L, '{"decision_maker":true,"delivery_need":true,"window_fit":true}')$$, t.id('p')), '42501', 'B67: a merchant cannot qualify prospects');
select t.as_service();
select t.throws(format($$select public.qualify_prospect(%L, '{"decision_maker":true,"delivery_need":true,"window_fit":true}')$$, t.id('p')), '42501', 'B67: automation cannot qualify (answers are human)');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((public.qualify_prospect(t.id('m'), '{"decision_maker":true,"delivery_need":true,"window_fit":true}')->>'result') = 'not_qualified',
  'B67: outside the service area is not qualified');
select t.ok((select qualification->'reasons' ? 'outside the pilot service area' from public.merchant_prospects where id = t.id('m')), 'B67: the reason is recorded');
select t.ok(t.stage(t.id('m')) = 'PROSPECT', 'B67: a failed qualification does not advance the stage');
select t.ok((public.qualify_prospect(t.id('p'), '{"decision_maker":true,"delivery_need":true,"window_fit":false,"current_method":"owner drives"}')->>'result') = 'qualified',
  'B67: in area, decision maker, need and volume qualifies (4 of 5)');
select t.ok(t.stage(t.id('p')) = 'QUALIFIED' and t.task_status(t.id('p'), 'qualify') = 'done' and t.open_task(t.id('p'), 'interview'),
  'B67: qualified closes the qualification task and opens the interview task');
select t.ok(t.events(t.id('p'), 'QUALIFIED') = 1, 'B67: QUALIFIED is evented (worker records the pricing assessment)');

-- pricing assessment is worker-only and needs a qualified prospect
select t.throws(format($$select public.record_pricing_assessment(%L, t.assessment())$$, t.id('p')), '42501', 'B67: staff cannot write an assessment');
select t.as_service();
select t.ok(public.record_pricing_assessment(t.id('m'), t.assessment()) = 'skipped_not_qualified', 'B67: no assessment for an unqualified prospect');
select t.throws(format($$select public.record_pricing_assessment(%L, '{"kind":"other"}')$$, t.id('p')), 'not a prospect pricing assessment', 'B67: only engine-shaped assessments');
select t.ok(public.record_pricing_assessment(t.id('p'), t.assessment()) = 'recorded', 'B67: the worker records the assessment');
select t.ok(public.record_pricing_assessment(t.id('p'), t.assessment()) = 'unchanged', 'B67: a replayed assessment is a no-op');
select t.ok(t.stage(t.id('p')) = 'QUALIFIED', 'B67: an assessment alone does not skip the interview');

-- follow-up drafts are review items, never sent
select t.ok(public.record_followup_draft(t.id('p'), 'interest', 'Subject line', 'Draft body for review') = 'recorded', 'B67: a draft is recorded');
select t.ok(public.record_followup_draft(t.id('p'), 'interest', 'Subject line', 'Draft body for review') = 'skipped_open_draft', 'B67: one open draft per prospect');
select t.ok((select detail->>'delivery' like 'none%' and (detail->>'sendable')::boolean from public.prospect_tasks
              where prospect_id = t.id('p') and kind = 'review_followup_draft'), 'B67: the draft says it is not delivered; sendable only with consent');

-- interview (human evidence) -> PRICING_REVIEW because the assessment exists
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.record_validation_step(t.id('p'), 'INTERVIEWED', '{"interviewed_on":"2026-12-14","notes":"synthetic interview: two vans, weekday mornings"}');
select t.ok(t.stage(t.id('p')) = 'PRICING_REVIEW' and t.task_status(t.id('p'), 'interview') = 'done' and t.open_task(t.id('p'), 'pricing_review'),
  'B67: interviewed + assessed is PRICING_REVIEW with a pricing task');
select public.record_validation_step(t.id('p'), 'INTERESTED', '{"stated_need":"weekday wholesale runs"}');
select t.ok(t.stage(t.id('p')) = 'PRICING_REVIEW', 'B67: interest evidence keeps the pricing review');
select public.record_validation_step(t.id('p'), 'PRICE_ACCEPTED', '{"price_cents":1300,"accepted_by":"Synthetic Owner","evidence_ref":"notes-2026-12-15"}');
select t.ok(t.stage(t.id('p')) = 'PRICE_ACCEPTED' and t.task_status(t.id('p'), 'pricing_review') = 'done', 'B67: price accepted closes the pricing task');
select t.ok((select jsonb_array_length(detail->'onboarding_recommendation') = 6 from public.prospect_tasks where prospect_id = t.id('p') and kind = 'commitment_review' and status = 'open'),
  'B67: price accepted opens the commitment review with an onboarding recommendation');
select public.record_validation_step(t.id('p'), 'PILOT_COMMITTED', '{"signed_ref":"pilot-synthetic-01","committed_by":"Synthetic Owner"}');
select t.ok(t.stage(t.id('p')) = 'PILOT_COMMITTED' and t.task_status(t.id('p'), 'commitment_review') = 'done' and t.open_task(t.id('p'), 'onboarding'),
  'B67: commitment closes the review and opens onboarding');

-- onboarding: linking the organization; activation gates are computed
select public.advance_prospect(t.id('p'), 'onboarding', null, '10000000-0000-0000-0000-00000000000b');
select t.ok(t.stage(t.id('p')) = 'ONBOARDING' and t.task_status(t.id('p'), 'onboarding') = 'done', 'B67: a linked organization is ONBOARDING');
select t.ok((select detail->'missing_at_entry' ? 'agreement_active' from public.prospect_tasks where prospect_id = t.id('p') and kind = 'activation_review'),
  'B67: the activation task lists the missing gate');
select t.ok((public.merchant_activation_eligibility(t.id('p'))->>'eligible')::boolean = false, 'B67: not eligible without an active agreement');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_merchant_agreement('10000000-0000-0000-0000-00000000000b', '{"return_cents":500}');
select t.ok((public.merchant_activation_eligibility(t.id('p'))->>'eligible')::boolean, 'B67: eligible once every gate is met');
select t.as_service();
select t.ok(public.pipeline_sweep() = 0 and t.stage(t.id('p')) = 'ONBOARDING', 'B67: eligibility alone is not ACTIVE (needs a completed delivery)');

-- first completed delivery (prerequisite fixture) -> ACTIVE via the sweep
select t.as_user('00000000-0000-0000-0000-0000000000b1');
insert into ids values ('o', public.create_order('10000000-0000-0000-0000-00000000000b', t.order_payload('B67-P1'), 'idem-B67-P1'));
reset role;
-- prerequisite only (the order lifecycle is tested elsewhere): mark it delivered without the order-flow triggers
set session_replication_role = replica;
update public.delivery_orders set status = 'delivered' where id = t.id('o');
set session_replication_role = origin;
select t.as_service();
select t.ok(public.pipeline_sweep() = 1 and t.stage(t.id('p')) = 'ACTIVE', 'B67: the sweep moves an eligible merchant with a delivery to ACTIVE');
select t.ok(t.task_status(t.id('p'), 'activation_review') = 'done', 'B67: ACTIVE closes the activation task');
select t.ok(public.pipeline_sweep() = 0, 'B67: the sweep is idempotent');

-- lifecycle: no orders for 14 days -> AT_RISK, 30 days -> INACTIVE, a new order -> ACTIVE
reset role;
update public.delivery_orders set created_at = now() - interval '15 days' where organization_id = '10000000-0000-0000-0000-00000000000b';
select t.as_service();
select t.ok(public.pipeline_sweep() = 1 and t.stage(t.id('p')) = 'AT_RISK' and t.open_task(t.id('p'), 'retention_review'), 'B67: 15 quiet days is AT_RISK with a retention review');
select t.ok(t.events(t.id('p'), 'AT_RISK') = 1, 'B67: AT_RISK is evented (worker drafts the check-in)');
reset role;
update public.delivery_orders set created_at = now() - interval '31 days' where organization_id = '10000000-0000-0000-0000-00000000000b';
select t.as_service();
select t.ok(public.pipeline_sweep() = 1 and t.stage(t.id('p')) = 'INACTIVE', 'B67: 31 quiet days is INACTIVE');
select t.ok(t.task_status(t.id('p'), 'retention_review') = 'cancelled' and t.open_task(t.id('p'), 'inactive_review'), 'B67: inactive cancels open work and opens an inactive review');
reset role;
update public.delivery_orders set created_at = now() where organization_id = '10000000-0000-0000-0000-00000000000b';
select t.as_service();
select t.ok(public.pipeline_sweep() = 1 and t.stage(t.id('p')) = 'ACTIVE' and t.task_status(t.id('p'), 'inactive_review') = 'done', 'B67: a new order reactivates');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws('select public.pipeline_sweep()', '42501', 'B67: staff cannot run the sweep');

-- tasks: staff close with an outcome; RLS
select t.as_service();
select t.ok(public.record_followup_draft(t.id('p'), 'at_risk', 'Checking in', 'Draft body for review again') = 'recorded', 'B67: the earlier draft was cancelled by INACTIVE, so a new one is recorded');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.close_prospect_task((select id from public.prospect_tasks where prospect_id = %L and kind = 'review_followup_draft' and status = 'open'), 'done', '')$$, t.id('p')),
  'outcome', 'B67: closing needs an outcome');
select public.close_prospect_task((select id from public.prospect_tasks where prospect_id = t.id('p') and kind = 'review_followup_draft' and status = 'open'), 'cancelled', 'discarded, will call instead');
select t.ok(t.task_status(t.id('p'), 'review_followup_draft') = 'cancelled', 'B67: a discarded draft is closed with its outcome');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.prospect_tasks) and (select count(*) = 0 from public.merchant_prospects), 'B67: merchants see no pipeline');

-- lost / declined is INACTIVE and cancels work; audit trail of stages
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.advance_prospect(t.id('m'), 'lost', 'not in the service area');
select t.ok(t.stage(t.id('m')) = 'INACTIVE', 'B67: lost is INACTIVE');
reset role;
select t.ok((select array_agg(to_stage order by id) from public.prospect_activities where prospect_id = t.id('p') and kind = 'pipeline_changed')
  = array['INTEREST_RECEIVED','QUALIFIED','PRICING_REVIEW','PRICE_ACCEPTED','PILOT_COMMITTED','ONBOARDING','ACTIVE','AT_RISK','INACTIVE','ACTIVE'],
  'B67: every stage entry is recorded in order');
select t.ok((select count(*) >= 7 from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id
              where i.aggregate_id = t.id('p')::text and r.step_key like 'pipeline_%'), 'B67: WF01 records the pipeline steps');

