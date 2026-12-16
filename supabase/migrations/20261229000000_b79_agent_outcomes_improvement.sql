-- B79: AI workforce outcome feedback (WF21) and governed improvement.
-- * agent_run_outcomes: one per reviewed recommendation. It records the recommendation, reason, confidence, the human
--   decision, the authorized action a person executed, the actual result, the measured improvement, human feedback and the
--   agent, policy and instruction versions. Humans record it; agents and service code cannot.
-- * WF21 v2: outcome_feedback is an observable human step (source agent_outcome).
-- * agent_performance: per agent, instruction version and mode (deterministic vs live model).
-- * agent_improvement_proposals: Observe -> Evaluate (deterministic evaluator) -> Recommend -> Human review (owner/admin, aal2,
--   not the proposer) -> Versioned approval -> Controlled activation (a new instruction version). Only instructions can be
--   changed this way. Permissions, thresholds, pricing, pay, payouts and governance are not reachable: a "governance_review"
--   finding is a note for the policy owner and can never be activated.

create table public.agent_run_outcomes (
  id bigint generated always as identity primary key,
  run_id uuid not null unique references public.agent_runs(id),
  agent_code text not null references public.agent_definitions(code),
  policy_version text not null,
  instruction_version text,
  mode text not null,
  recommendation text,
  reason text,
  confidence numeric(4,3),
  decision text not null check (decision in ('accepted','rejected','not_reviewed')),
  authorized_action text check (authorized_action is null or authorized_action ~ '^[a-z][a-z0-9_.:-]{1,79}$'),
  action_ref text check (length(action_ref) <= 120),
  result_status text not null check (result_status in ('succeeded','failed','not_executed','superseded')),
  actual_result jsonb not null default '{}',
  improvement_metric text check (length(improvement_metric) <= 80),
  baseline numeric,
  observed numeric,
  higher_is_better boolean,
  improvement numeric generated always as (case when higher_is_better then observed - baseline else baseline - observed end) stored,
  human_feedback text check (length(human_feedback) <= 1000),
  rating smallint check (rating between -1 and 1),
  recorded_by uuid not null references auth.users(id),
  recorded_at timestamptz not null default now(),
  constraint outcome_rejected_not_executed check (decision <> 'rejected' or result_status in ('not_executed','superseded')),
  constraint outcome_executed_needs_acceptance check (result_status not in ('succeeded','failed') or (decision = 'accepted' and authorized_action is not null)),
  constraint outcome_metric_complete check ((improvement_metric is null) = (baseline is null) and (baseline is null) = (observed is null)
                                            and (improvement_metric is null or higher_is_better is not null))
);
create index agent_run_outcomes_agent_idx on public.agent_run_outcomes (agent_code, recorded_at desc);
create index agent_run_outcomes_recorded_by_idx on public.agent_run_outcomes (recorded_by);
alter table public.agent_run_outcomes enable row level security;
revoke all on public.agent_run_outcomes from anon, authenticated;
grant select on public.agent_run_outcomes to authenticated;
create policy agent_run_outcomes_read on public.agent_run_outcomes for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create trigger agent_run_outcomes_immutable before update or delete on public.agent_run_outcomes for each row execute function app_private.append_only();

create or replace function public.record_agent_outcome(p_run uuid, p jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare r public.agent_runs; d public.agent_definitions; v_decision text; v_id bigint;
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','dispatcher','finance']),
    'platform staff only: outcomes are recorded by people');
  select * into r from public.agent_runs where id = p_run;
  perform app_private.require(found and r.status in ('proposed','escalated'), 'only recommendations have outcomes', '22023');
  select * into d from public.agent_definitions where code = r.agent_code;
  select decision into v_decision from public.agent_run_reviews where run_id = p_run;
  v_decision := coalesce(v_decision, 'not_reviewed');
  perform app_private.require(v_decision <> 'not_reviewed' or (p->>'result_status') = 'superseded',
    'review the recommendation before recording its outcome', '22023');
  insert into public.agent_run_outcomes (run_id, agent_code, policy_version, instruction_version, mode, recommendation, reason, confidence,
    decision, authorized_action, action_ref, result_status, actual_result, improvement_metric, baseline, observed, higher_is_better,
    human_feedback, rating, recorded_by)
  values (p_run, r.agent_code, d.policy_version, r.instruction_version, r.mode, r.action,
    coalesce(array_to_string(r.evidence, '; '), r.denial_reason), r.confidence, v_decision,
    nullif(p->>'authorized_action', ''), nullif(p->>'action_ref', ''), p->>'result_status', coalesce(p->'actual_result', '{}'),
    nullif(p->>'improvement_metric', ''), (p->>'baseline')::numeric, (p->>'observed')::numeric, (p->>'higher_is_better')::boolean,
    nullif(trim(coalesce(p->>'human_feedback', '')), ''), (p->>'rating')::smallint, (select auth.uid()))
  returning id into v_id;
  perform app_private.audit(r.organization_id, 'agent.outcome_recorded', 'agent_run', p_run::text, null,
    jsonb_build_object('result_status', p->>'result_status', 'authorized_action', p->>'authorized_action', 'decision', v_decision));
  return v_id;
end; $$;
revoke all on function public.record_agent_outcome(uuid, jsonb) from public, anon;
grant execute on function public.record_agent_outcome(uuid, jsonb) to authenticated;

create or replace function app_private.wf_agent_outcome() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.wf_signal('agent_outcome', 'recorded', new.run_id::text, null, null, 'agent_run_outcomes:' || new.id,
    jsonb_build_object('result_status', new.result_status));
  return new;
end; $$;
create trigger agent_run_outcomes_workflow after insert on public.agent_run_outcomes for each row execute function app_private.wf_agent_outcome();

select app_private.wf_redefine('WF21', 1440, array['worker agent handlers (B64)','review_agent_run','record_agent_outcome','set_agent_enabled'], $j$[
  ["recommendation","Recommendation within policy","agent","proposed","state","AUTOMATED_LOCAL","S,T","hq",null,"recommended"],
  ["escalated","Escalated for human approval","agent","escalated","state","AUTOMATED_LOCAL","S","hq","A human reviews the agent recommendation"],
  ["escalation_event","Escalation event","event","agent.escalated","event","AUTOMATED_LOCAL",null,"hq"],
  ["denied","Denied by policy","agent","denied","state","AUTOMATED_LOCAL","S,T","hq",null,"denied"],
  ["killed","Kill switch engaged","agent","killed","state","AUTOMATED_LOCAL","S,T","hq",null,"killed"],
  ["failed","Agent run failed","agent","failed","state","AUTOMATED_LOCAL","S","hq","Review the failed agent run"],
  ["approved","Approved by a human","agent_review","accepted","human","ASSISTED","T","hq",null,"approved"],
  ["rejected","Rejected by a human","agent_review","rejected","human","ASSISTED","T","hq",null,"rejected"],
  ["authorized_command","Authorized command",null,null,"human","MANUAL",null,"hq",null,null,"approved recommendations are executed by a person through the governed RPC"],
  ["outcome_feedback","Outcome feedback (result, measured improvement, human feedback)","agent_outcome","recorded","human","ASSISTED","P","hq",null,null,"B79: record_agent_outcome; feeds agent_performance and the improvement evaluator"]]$j$,
  'B79: WF21 outcome feedback is recorded (was NOT_IMPLEMENTED)');

create or replace view public.agent_performance with (security_invoker = true) as
select r.agent_code, coalesce(r.instruction_version, 'none') instruction_version, r.mode,
  count(*)::int runs,
  count(*) filter (where r.status in ('proposed','escalated'))::int recommendations,
  count(*) filter (where r.status = 'escalated')::int escalated,
  count(*) filter (where r.status = 'denied')::int denied,
  count(*) filter (where r.status = 'failed')::int failed,
  count(v.id)::int reviewed,
  count(*) filter (where v.decision = 'accepted')::int accepted,
  count(*) filter (where v.decision = 'rejected')::int rejected,
  round(avg(r.confidence) filter (where v.decision = 'accepted'), 3) avg_confidence_accepted,
  round(avg(r.confidence) filter (where v.decision = 'rejected'), 3) avg_confidence_rejected,
  count(o.id)::int outcomes,
  count(*) filter (where o.result_status = 'succeeded')::int succeeded,
  count(*) filter (where o.result_status = 'failed')::int outcome_failed,
  round(avg(o.improvement), 3) avg_improvement,
  round(avg(o.rating), 3) avg_rating,
  coalesce(sum(r.cost_cents), 0)::int cost_cents
from public.agent_runs r
left join public.agent_run_reviews v on v.run_id = r.id
left join public.agent_run_outcomes o on o.run_id = r.id
group by r.agent_code, coalesce(r.instruction_version, 'none'), r.mode;
revoke all on public.agent_performance from public, anon, authenticated;
grant select on public.agent_performance to authenticated;

create table public.agent_improvement_proposals (
  id uuid primary key default gen_random_uuid(),
  agent_code text not null references public.agent_definitions(code),
  kind text not null check (kind in ('instructions','governance_review')),
  from_version text,
  proposed_version text check (proposed_version ~ '^v[0-9]+$'),
  proposed_instructions text,
  rationale text not null check (length(rationale) between 10 and 2000),
  evaluation jsonb not null,
  status text not null default 'proposed' check (status in ('proposed','approved','rejected','activated','withdrawn')),
  proposed_by text not null,
  proposer_user uuid references auth.users(id),
  reviewed_by uuid references auth.users(id), review_note text, reviewed_at timestamptz,
  activated_by uuid references auth.users(id), activated_at timestamptz,
  created_at timestamptz not null default now(),
  constraint improvement_instructions_shape check (kind <> 'instructions'
    or (proposed_version is not null and length(proposed_instructions) between 20 and 8000)),
  constraint improvement_governance_never_activated check (kind <> 'governance_review' or status <> 'activated')
);
create unique index agent_improvement_one_open on public.agent_improvement_proposals (agent_code, kind) where status in ('proposed','approved');
create index agent_improvement_agent_idx on public.agent_improvement_proposals (agent_code, created_at desc);
create index agent_improvement_proposer_idx on public.agent_improvement_proposals (proposer_user);
create index agent_improvement_reviewed_by_idx on public.agent_improvement_proposals (reviewed_by);
create index agent_improvement_activated_by_idx on public.agent_improvement_proposals (activated_by);
alter table public.agent_improvement_proposals enable row level security;
revoke all on public.agent_improvement_proposals from anon, authenticated;
grant select on public.agent_improvement_proposals to authenticated;
create policy agent_improvement_read on public.agent_improvement_proposals for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

create or replace function app_private.agent_improvement_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'improvement proposals are retained' using errcode = '42501'; end if;
  if (new.agent_code, new.kind, new.from_version, new.proposed_version, new.proposed_instructions, new.rationale, new.evaluation, new.proposed_by, new.created_at)
     is distinct from (old.agent_code, old.kind, old.from_version, old.proposed_version, old.proposed_instructions, old.rationale, old.evaluation, old.proposed_by, old.created_at)
     or not ((old.status = 'proposed' and new.status in ('approved','rejected','withdrawn'))
          or (old.status = 'approved' and new.status in ('activated','withdrawn'))) then
    raise exception 'improvement proposals are immutable; status moves proposed -> approved/rejected -> activated' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger agent_improvement_guard before update or delete on public.agent_improvement_proposals
  for each row execute function app_private.agent_improvement_guard();

-- Recommend: the evaluator (service role) or a platform owner/admin. Agents have no path to this function.
create or replace function public.propose_agent_improvement(p_agent text, p_kind text, p_instructions text, p_rationale text,
  p_evaluation jsonb, p_proposed_by text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_from text; v_next text; v_id uuid; v_uid uuid := (select auth.uid());
begin
  perform app_private.require(v_uid is null or app_private.is_platform_role(array['owner','admin']), 'platform owner/admin or the evaluator only');
  perform app_private.require(exists (select 1 from public.agent_definitions where code = p_agent), 'unknown agent', '22023');
  select version into v_from from public.agent_instruction_versions where agent_code = p_agent and status = 'active';
  if p_kind = 'instructions' then
    select 'v' || (coalesce(max(substr(version, 2)::int), 0) + 1) into v_next from public.agent_instruction_versions where agent_code = p_agent;
  end if;
  insert into public.agent_improvement_proposals (agent_code, kind, from_version, proposed_version, proposed_instructions, rationale, evaluation,
    proposed_by, proposer_user)
  values (p_agent, p_kind, v_from, v_next, case when p_kind = 'instructions' then p_instructions end, p_rationale, coalesce(p_evaluation, '{}'),
    coalesce(nullif(p_proposed_by, ''), coalesce(v_uid::text, 'evaluator')), v_uid)
  returning id into v_id;
  perform app_private.audit(null, 'agent.improvement_proposed', 'agent', p_agent,
    null, jsonb_build_object('proposal', v_id, 'kind', p_kind, 'from', v_from, 'to', v_next, 'by', coalesce(nullif(p_proposed_by, ''), v_uid::text)));
  return v_id;
end; $$;
revoke all on function public.propose_agent_improvement(text, text, text, text, jsonb, text) from public, anon;
grant execute on function public.propose_agent_improvement(text, text, text, text, jsonb, text) to authenticated, service_role;

-- Human review: owner/admin, privileged session, never the proposer.
create or replace function public.review_agent_improvement(p_id uuid, p_decision text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare p public.agent_improvement_proposals; v_uid uuid := (select auth.uid());
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_decision in ('approved','rejected'), 'decision must be approved or rejected', '22023');
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 5, 'a review note is required', '22023');
  select * into p from public.agent_improvement_proposals where id = p_id for update;
  perform app_private.require(found and p.status = 'proposed', 'only open proposals can be reviewed', '22023');
  perform app_private.require(p.proposer_user is distinct from v_uid, 'the proposer cannot review their own proposal');
  update public.agent_improvement_proposals set status = p_decision, reviewed_by = v_uid, review_note = trim(p_note), reviewed_at = now() where id = p_id;
  perform app_private.audit(null, 'agent.improvement_reviewed', 'agent', p.agent_code, jsonb_build_object('status', 'proposed'),
    jsonb_build_object('proposal', p_id, 'status', p_decision, 'note', trim(p_note)));
end; $$;
revoke all on function public.review_agent_improvement(uuid, text, text) from public, anon;
grant execute on function public.review_agent_improvement(uuid, text, text) to authenticated;

-- Controlled activation: publishes the approved instructions as a new version. Nothing else about the agent changes.
create or replace function public.activate_agent_improvement(p_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.agent_improvement_proposals; v_uid uuid := (select auth.uid()); v_active text; v_schema jsonb;
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  select * into p from public.agent_improvement_proposals where id = p_id for update;
  perform app_private.require(found and p.status = 'approved', 'only approved proposals can be activated', '22023');
  perform app_private.require(p.kind = 'instructions', 'governance findings are decided by the policy owner, not activated here', '22023');
  select version, output_schema into v_active, v_schema from public.agent_instruction_versions where agent_code = p.agent_code and status = 'active';
  perform app_private.require(v_active is not distinct from p.from_version, 'stale proposal: the active instructions changed after evaluation', '40001');
  update public.agent_instruction_versions set status = 'retired' where agent_code = p.agent_code and status = 'active';
  insert into public.agent_instruction_versions (agent_code, version, instructions, output_schema, created_by)
  values (p.agent_code, p.proposed_version, p.proposed_instructions, coalesce(v_schema, '{}'), v_uid);
  update public.agent_improvement_proposals set status = 'activated', activated_by = v_uid, activated_at = now() where id = p_id;
  perform app_private.audit(null, 'agent.improvement_activated', 'agent', p.agent_code, jsonb_build_object('version', v_active),
    jsonb_build_object('proposal', p_id, 'version', p.proposed_version));
  return p.proposed_version;
end; $$;
revoke all on function public.activate_agent_improvement(uuid) from public, anon;
grant execute on function public.activate_agent_improvement(uuid) to authenticated;
