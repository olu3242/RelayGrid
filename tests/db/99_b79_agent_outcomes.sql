-- B79: WF21 outcome feedback and governed improvement (propose -> human review -> versioned activation).
\ir _helpers.sql
\ir _fixtures.sql

-- prerequisite: two recommendations recorded by the service path (as the worker does)
create temp table runs (k text primary key, id uuid);
grant select on runs to public;
insert into runs select 'a', public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"deterministic_fallback",
  "fallback_reason":"inference disabled","action":"message.draft","capability":"propose.message_draft","confidence":0.95,"evidence":["exception 1 opened"],"instruction_version":"v1"}');
insert into runs select 'b', public.record_agent_run('{"agent":"CLARA","trigger":"exception.opened","status":"proposed","mode":"deterministic_fallback",
  "fallback_reason":"inference disabled","action":"message.draft","capability":"propose.message_draft","confidence":0.95,"evidence":["exception 2 opened"],"instruction_version":"v1"}');

select t.throws(format($$select public.record_agent_outcome(%L, '{"result_status":"succeeded","authorized_action":"capture_notification"}')$$, (select id from runs where k='a')),
  'people', 'B79: the service path cannot record outcomes (humans only)');

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.record_agent_outcome(%L, '{"result_status":"succeeded","authorized_action":"capture_notification"}')$$, (select id from runs where k='a')),
  'review the recommendation', 'B79: an unreviewed recommendation has no executed outcome');
select public.review_agent_run((select id from runs where k='a'), 'accepted', 'draft is correct');
select public.review_agent_run((select id from runs where k='b'), 'rejected', 'tone too formal');
select t.throws(format($$select public.record_agent_outcome(%L, '{"result_status":"succeeded"}')$$, (select id from runs where k='a')),
  '23514', 'B79: an executed outcome names the authorized action');
select t.throws(format($$select public.record_agent_outcome(%L, '{"result_status":"succeeded","authorized_action":"capture_notification"}')$$, (select id from runs where k='b')),
  '23514', 'B79: a rejected recommendation cannot have been executed');
select t.ok(public.record_agent_outcome((select id from runs where k='a'), '{"result_status":"succeeded","authorized_action":"capture_notification","action_ref":"notif-1",
  "actual_result":{"sent":false,"captured":true},"improvement_metric":"minutes_to_first_response","baseline":45,"observed":12,"higher_is_better":false,
  "human_feedback":"saved time","rating":1}') > 0, 'B79: an accepted, executed recommendation records its outcome');
select t.ok(public.record_agent_outcome((select id from runs where k='b'), '{"result_status":"not_executed","human_feedback":"tone too formal","rating":-1}') > 0,
  'B79: a rejected recommendation records why it was not executed');
select t.ok((select improvement = 33 and decision = 'accepted' and policy_version is not null and instruction_version = 'v1' and mode = 'deterministic_fallback'
  and recommendation = 'message.draft' and confidence = 0.95 from public.agent_run_outcomes where run_id = (select id from runs where k='a')),
  'B79: outcome stores decision, measured improvement, agent/policy/instruction versions and mode');
select t.throws(format($$select public.record_agent_outcome(%L, '{"result_status":"not_executed"}')$$, (select id from runs where k='b')),
  '23505', 'B79: one outcome per recommendation');
select t.as_service();
select t.throws($$update public.agent_run_outcomes set rating = 0$$, 'append-only', 'B79: outcomes are append-only');

select t.ok(exists (select 1 from public.workflow_step_runs s join public.workflow_instances w on w.id = s.instance_id
  where w.definition_code = 'WF21' and w.aggregate_id = (select id::text from runs where k='a') and s.step_key = 'outcome_feedback'),
  'B79: WF21 records the outcome_feedback step');
select t.ok((select st.automation from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
  where d.code = 'WF21' and d.status = 'active' and st.step_key = 'outcome_feedback') = 'ASSISTED', 'B79: WF21 v2 outcome feedback is no longer NOT_IMPLEMENTED');

select t.ok((select reviewed = 2 and accepted = 1 and rejected = 1 and outcomes = 2 and succeeded = 1 and avg_improvement = 33
  from public.agent_performance where agent_code = 'CLARA' and instruction_version = 'v1' and mode = 'deterministic_fallback'), 'B79: agent_performance aggregates per version and mode');

-- governed improvement
create temp table defs_before as select code, capabilities, triggers, confidence_threshold, max_cost_cents, max_retries, enabled, policy_version from public.agent_definitions;
create temp table prop (id uuid);
grant select on prop to public;
insert into prop select public.propose_agent_improvement('CLARA', 'instructions', 'You are CLARA. Propose only; never execute. Keep drafts short and cite the order.',
  'acceptance below threshold', '{"evaluator":"agent-eval-v1"}', 'evaluator:agent-eval-v1');
select t.ok((select from_version = 'v1' and proposed_version = 'v2' and status = 'proposed' and proposer_user is null from public.agent_improvement_proposals where id = (select id from prop)),
  'B79: the evaluator proposes the next instruction version');
select t.throws($$select public.propose_agent_improvement('CLARA', 'instructions', 'You are CLARA. Another open draft for the same agent.', 'second draft', '{}', 'evaluator')$$,
  '23505', 'B79: one open proposal per agent and kind');
select t.throws(format($$select public.review_agent_improvement(%L, 'approved', 'looks right')$$, (select id from prop)), 'owner/admin', 'B79: the service path cannot approve');
select t.throws(format($$select public.activate_agent_improvement(%L)$$, (select id from prop)), 'owner/admin', 'B79: the service path cannot activate');

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.review_agent_improvement(%L, 'approved', 'looks right')$$, (select id from prop)), 'owner/admin', 'B79: dispatchers cannot approve');
select t.as_service();
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal1"}');
select t.throws(format($$select public.review_agent_improvement(%L, 'approved', 'looks right')$$, (select id from prop)), 'aal2', 'B79: approval needs an MFA session');
select t.as_service();
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws(format($$select public.activate_agent_improvement(%L)$$, (select id from prop)), 'only approved', 'B79: activation needs approval first');
select public.review_agent_improvement((select id from prop), 'approved', 'clear improvement, keep the guardrails');
select t.ok(public.activate_agent_improvement((select id from prop)) = 'v2', 'B79: activation publishes v2');
select t.as_service();
select t.ok((select array_agg(version || ':' || status order by version) from public.agent_instruction_versions where agent_code = 'CLARA') = array['v1:retired','v2:active'],
  'B79: v1 retired, v2 active, history kept');
select t.ok((select status = 'activated' and activated_by is not null and reviewed_by is not null from public.agent_improvement_proposals where id = (select id from prop)),
  'B79: the proposal records who approved and activated it');
select t.ok((select count(*) from public.audit_events where action in ('agent.improvement_proposed','agent.improvement_reviewed','agent.improvement_activated')) = 3,
  'B79: every step is audited');
select t.throws($$update public.agent_improvement_proposals set proposed_instructions = 'tampered instructions text here'$$, '42501', 'B79: proposals are immutable');

-- a human proposer cannot review their own proposal; stale proposals are refused; governance findings never activate
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
create temp table prop2 as select public.propose_agent_improvement('CLARA', 'instructions', 'You are CLARA. A human-authored v3 draft for review.', 'manual revision', '{}', null) id;
select t.throws(format($$select public.review_agent_improvement(%L, 'approved', 'self approval')$$, (select id from prop2)), 'proposer', 'B79: no self-approval');
select t.as_service();
insert into prop select public.propose_agent_improvement('ATLAS', 'governance_review', null, 'confidence does not separate accepted from rejected', '{}', 'evaluator');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.review_agent_improvement((select id from public.agent_improvement_proposals where agent_code = 'ATLAS'), 'approved', 'take to the policy owner');
select t.throws(format($$select public.activate_agent_improvement(%L)$$, (select id from public.agent_improvement_proposals where agent_code = 'ATLAS')),
  'policy owner', 'B79: governance findings are never activated');
select t.as_service();
select t.ok(not exists (select code, capabilities, triggers, confidence_threshold, max_cost_cents, max_retries, enabled, policy_version from public.agent_definitions
  except select * from defs_before), 'B79: no permission, threshold, budget, kill-switch or policy change happened through the improvement path');
