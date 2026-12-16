-- B67 merchant pipeline and customer lifecycle.
--
-- * pipeline_stage (PROSPECT … INACTIVE) is DERIVED from recorded facts by a BEFORE trigger: CRM stage, qualification,
--   validation evidence (record_validation_step, human-only), pricing assessment, the converted organization's onboarding
--   gates and its order activity. Nobody sets it directly.
-- * Entering a stage runs the automation chain synchronously (AFTER trigger): work items in prospect_tasks, an activity row,
--   a workflow signal (WF01) and the outbox event prospect.pipeline_changed. The worker subscribes to that event to record
--   the follow-up draft (interest, at risk) and the indicative pricing assessment (qualified) with the TypeScript engines.
-- * Time-based lifecycle (AT_RISK / INACTIVE) and facts held outside the prospect row are picked up by pipeline_sweep(),
--   which the worker tick calls (service only).
-- * Nothing here contacts anyone: drafts are review items, never notifications.

alter table public.merchant_prospects
  add column pipeline_stage text not null default 'PROSPECT' check (pipeline_stage in ('PROSPECT','INTEREST_RECEIVED','QUALIFIED',
    'INTERVIEWED','PRICING_REVIEW','PRICE_ACCEPTED','PILOT_COMMITTED','ONBOARDING','ACTIVE','AT_RISK','INACTIVE')),
  add column pipeline_changed_at timestamptz,
  add column pipeline_checked_at timestamptz,
  add column qualification jsonb check (qualification is null or jsonb_typeof(qualification) = 'object'),
  add column pricing_assessment jsonb check (pricing_assessment is null or jsonb_typeof(pricing_assessment) = 'object');
create index merchant_prospects_pipeline_idx on public.merchant_prospects(pipeline_stage);

alter table public.prospect_activities drop constraint prospect_activities_kind_check;
alter table public.prospect_activities add constraint prospect_activities_kind_check
  check (kind in ('created','stage_changed','note','followup_draft','pipeline_changed','qualification','pricing_assessment','task'));

insert into app_private.settings (key, value) values ('pipeline_at_risk_days', '14'), ('pipeline_inactive_days', '30')
  on conflict (key) do nothing;

create table public.prospect_tasks (
  id uuid primary key default gen_random_uuid(),
  prospect_id uuid not null references public.merchant_prospects(id) on delete cascade,
  kind text not null check (kind in ('qualify','review_followup_draft','interview','pricing_review','commitment_review','onboarding',
                                     'activation_review','retention_review','inactive_review')),
  status text not null default 'open' check (status in ('open','done','cancelled')),
  owner_role text not null check (owner_role in ('ops','hq')),
  title text not null,
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object'),
  due_at timestamptz,
  created_by_stage text,
  outcome text check (length(outcome) <= 500),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by uuid,
  check ((status = 'open') = (closed_at is null))
);
create unique index prospect_tasks_one_open on public.prospect_tasks(prospect_id, kind) where status = 'open';
create index prospect_tasks_open_idx on public.prospect_tasks(status, due_at);
alter table public.prospect_tasks enable row level security;
revoke all on public.prospect_tasks from anon, authenticated;
grant select on public.prospect_tasks to authenticated;
create policy prospect_tasks_read on public.prospect_tasks for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));

------------------------------------------------------------------------------------------------------------------------
-- Activation gates for a prospect's merchant organization (computed, never a checkbox).
create or replace function app_private.prospect_activation(p public.merchant_prospects) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := p.converted_organization_id; g jsonb;
begin
  g := jsonb_build_object(
    'price_accepted', p.validation_evidence ? 'PRICE_ACCEPTED',
    'pilot_committed', p.validation_evidence ? 'PILOT_COMMITTED',
    'organization_linked', v_org is not null,
    'organization_verified', coalesce((select o.verification_status = 'verified' from public.organizations o where o.id = v_org), false),
    'has_admin', exists (select 1 from public.organization_memberships m where m.organization_id = v_org and m.role in ('owner','admin') and m.status = 'active'),
    'agreement_active', exists (select 1 from public.merchant_agreements a where a.organization_id = v_org and a.status = 'active'));
  return jsonb_build_object('gates', g,
    'eligible', not exists (select 1 from jsonb_each(g) e where e.value = 'false'::jsonb),
    'missing', coalesce((select jsonb_agg(e.key order by e.key) from jsonb_each(g) e where e.value = 'false'::jsonb), '[]'),
    'first_delivery_completed', exists (select 1 from public.delivery_orders d where d.organization_id = v_org
                                          and d.status in ('delivered','settlement_pending','settled','closed')));
end; $$;
revoke all on function app_private.prospect_activation(public.merchant_prospects) from public;

create or replace function public.merchant_activation_eligibility(p_prospect uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare p public.merchant_prospects;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform staff only', '42501');
  select * into p from public.merchant_prospects where id = p_prospect;
  perform app_private.require(found, 'prospect not found', '22023');
  return app_private.prospect_activation(p) || jsonb_build_object('pipeline_stage', p.pipeline_stage);
end; $$;
revoke all on function public.merchant_activation_eligibility(uuid) from public, anon;
grant execute on function public.merchant_activation_eligibility(uuid) to authenticated, service_role;

-- The derivation. Order matters: closed > lifecycle (needs activation + delivery) > onboarding > evidence > qualification.
create or replace function app_private.prospect_pipeline_stage(p public.merchant_prospects) returns text
language plpgsql stable security definer set search_path = '' as $$
declare v_last timestamptz; a jsonb;
        v_risk int := coalesce((app_private.setting('pipeline_at_risk_days'))::int, 14);
        v_inactive int := coalesce((app_private.setting('pipeline_inactive_days'))::int, 30);
begin
  if p.stage = 'lost' or p.validation_stage = 'DECLINED' then return 'INACTIVE'; end if;
  if p.converted_organization_id is not null then
    a := app_private.prospect_activation(p);
    if (a->>'eligible')::boolean and (a->>'first_delivery_completed')::boolean then
      select max(d.created_at) into v_last from public.delivery_orders d
       where d.organization_id = p.converted_organization_id and d.status not in ('draft','quoted','cancelled');
      if v_last < now() - make_interval(days => v_inactive) then return 'INACTIVE'; end if;
      if v_last < now() - make_interval(days => v_risk) then return 'AT_RISK'; end if;
      return 'ACTIVE';
    end if;
    return 'ONBOARDING';
  end if;
  if p.validation_stage = 'PILOT_COMMITTED' then return 'PILOT_COMMITTED'; end if;
  if p.validation_stage = 'PRICE_ACCEPTED' then return 'PRICE_ACCEPTED'; end if;
  if p.validation_evidence ? 'INTERVIEWED' then
    return case when p.pricing_assessment is not null then 'PRICING_REVIEW' else 'INTERVIEWED' end;
  end if;
  if p.qualification->>'result' = 'qualified' then return 'QUALIFIED'; end if;
  if p.source = 'landing' or p.consent_to_contact or p.stage <> 'lead' then return 'INTEREST_RECEIVED'; end if;
  return 'PROSPECT';
end; $$;
revoke all on function app_private.prospect_pipeline_stage(public.merchant_prospects) from public;

create or replace function app_private.prospect_pipeline_derive() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v text := app_private.prospect_pipeline_stage(new);
begin
  if tg_op = 'INSERT' or v is distinct from old.pipeline_stage then
    new.pipeline_stage := v;
    new.pipeline_changed_at := now();
  else
    new.pipeline_stage := old.pipeline_stage;            -- never set directly
  end if;
  return new;
end; $$;
create trigger merchant_prospects_pipeline_derive before insert or update on public.merchant_prospects
  for each row execute function app_private.prospect_pipeline_derive();

create or replace function app_private.prospect_task(p_prospect uuid, p_kind text, p_owner text, p_title text, p_detail jsonb,
                                                     p_due interval, p_stage text) returns void
language sql security definer set search_path = '' as $$
  insert into public.prospect_tasks (prospect_id, kind, owner_role, title, detail, due_at, created_by_stage)
  values (p_prospect, p_kind, p_owner, p_title, coalesce(p_detail, '{}'), now() + p_due, p_stage)
  on conflict (prospect_id, kind) where status = 'open' do nothing;
$$;
revoke all on function app_private.prospect_task(uuid, text, text, text, jsonb, interval, text) from public;

-- The automation chain on stage entry.
create or replace function app_private.prospect_pipeline_enter() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_from text := case when tg_op = 'INSERT' then null else old.pipeline_stage end; v_to text := new.pipeline_stage;
        a jsonb;
begin
  if v_from is not distinct from v_to then return null; end if;
  insert into public.prospect_activities (prospect_id, kind, from_stage, to_stage, actor_user_id)
  values (new.id, 'pipeline_changed', v_from, v_to, app_private.actor_id());

  -- close work the new facts satisfy
  update public.prospect_tasks t set status = 'done', closed_at = now(), outcome = 'satisfied: pipeline reached ' || v_to
   where t.prospect_id = new.id and t.status = 'open' and (
         (t.kind = 'interview' and new.validation_evidence ? 'INTERVIEWED')
      or (t.kind = 'pricing_review' and v_to in ('PRICE_ACCEPTED','PILOT_COMMITTED','ONBOARDING','ACTIVE','AT_RISK'))
      or (t.kind = 'commitment_review' and v_to in ('PILOT_COMMITTED','ONBOARDING','ACTIVE','AT_RISK'))
      or (t.kind = 'onboarding' and v_to in ('ONBOARDING','ACTIVE','AT_RISK'))
      or (t.kind in ('activation_review','retention_review','inactive_review') and v_to = 'ACTIVE'));
  if v_to = 'INACTIVE' then
    update public.prospect_tasks t set status = 'cancelled', closed_at = now(), outcome = 'prospect inactive'
     where t.prospect_id = new.id and t.status = 'open';
  end if;

  case v_to
    when 'INTEREST_RECEIVED' then
      perform app_private.prospect_task(new.id, 'qualify', 'ops', 'Qualify ' || new.business_name,
        jsonb_build_object('checklist', jsonb_build_array('decision_maker','delivery_need','window_fit'),
                           'computed', jsonb_build_array('in_service_area','volume_stated'),
                           'consent_to_contact', new.consent_to_contact), interval '2 days', v_to);
    when 'QUALIFIED' then
      perform app_private.prospect_task(new.id, 'interview', 'hq', 'Discovery interview: ' || new.business_name,
        jsonb_build_object('workbook', 'docs/MERCHANT-DISCOVERY.md#ten-interview-workbook', 'record_with', 'record_validation_step INTERVIEWED'),
        interval '7 days', v_to);
    when 'PRICING_REVIEW' then
      perform app_private.prospect_task(new.id, 'pricing_review', 'hq', 'Pricing conversation: ' || new.business_name,
        jsonb_build_object('recommendation', new.pricing_assessment->'recommendation', 'pricing_version', new.pricing_assessment->'pricingVersion',
                           'guide', 'docs/MERCHANT-DISCOVERY.md#pricing-conversation-guide', 'record_with', 'record_validation_step PRICE_ACCEPTED'),
        interval '7 days', v_to);
    when 'PRICE_ACCEPTED' then
      -- onboarding recommendation travels with the commitment review
      perform app_private.prospect_task(new.id, 'commitment_review', 'hq', 'Pilot commitment review: ' || new.business_name,
        jsonb_build_object('onboarding_recommendation', jsonb_build_array(
            'create the merchant organization with create_partner_organization (links this prospect)',
            'verify organization identity', 'activate the merchant agreement at the accepted price',
            'invite a second user or dispatcher', 'submit the first order',
            case when coalesce(new.est_daily_orders, 0) >= 3 then 'set up a recurring schedule for regular volume' else 'review whether a recurring schedule fits' end),
          'template', 'docs/MERCHANT-DISCOVERY.md#pilot-commitment-template', 'record_with', 'record_validation_step PILOT_COMMITTED'),
        interval '7 days', v_to);
    when 'PILOT_COMMITTED' then
      perform app_private.prospect_task(new.id, 'onboarding', 'ops', 'Onboard ' || new.business_name,
        jsonb_build_object('checklist', 'docs/MERCHANT-DISCOVERY.md#onboarding-checklist', 'record_with', 'create_partner_organization'),
        interval '5 days', v_to);
    when 'ONBOARDING' then
      a := app_private.prospect_activation(new);
      perform app_private.prospect_task(new.id, 'activation_review', 'ops', 'Activation gates: ' || new.business_name,
        jsonb_build_object('missing_at_entry', a->'missing', 'live_check', 'merchant_activation_eligibility'), interval '7 days', v_to);
    when 'AT_RISK' then
      perform app_private.prospect_task(new.id, 'retention_review', 'hq', 'Retention review: ' || new.business_name,
        jsonb_build_object('reason', 'no submitted orders for pipeline_at_risk_days'), interval '3 days', v_to);
    when 'INACTIVE' then
      if v_from in ('ACTIVE','AT_RISK') then
        perform app_private.prospect_task(new.id, 'inactive_review', 'hq', 'Inactive merchant: ' || new.business_name,
          jsonb_build_object('reason', 'no submitted orders for pipeline_inactive_days', 'note', 'confirm the reason; no automated outreach'),
          interval '7 days', v_to);
      end if;
    else null;
  end case;

  perform app_private.wf_signal('pipeline', v_to, new.id::text, new.converted_organization_id, null,
                                app_private.wf_cause('merchant_prospects', new.id::text, 'pipeline:' || v_to), jsonb_build_object('from', v_from));
  perform app_private.emit('prospect.pipeline_changed', app_private.platform_org_id(), new.id::text,
                           jsonb_build_object('from', v_from, 'to', v_to));
  return null;
end; $$;
-- not "update of pipeline_stage": the BEFORE trigger sets it, and column lists only see the statement's SET list
create trigger merchant_prospects_workflow_pipeline_ins after insert on public.merchant_prospects
  for each row execute function app_private.prospect_pipeline_enter();
create trigger merchant_prospects_workflow_pipeline_upd after update on public.merchant_prospects
  for each row when (old.pipeline_stage is distinct from new.pipeline_stage) execute function app_private.prospect_pipeline_enter();

------------------------------------------------------------------------------------------------------------------------
-- Commands

-- Qualification: the conversation answers are human; service area and volume are computed. Re-qualifying is allowed.
create or replace function public.qualify_prospect(p_id uuid, p_answers jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.merchant_prospects; a jsonb := coalesce(p_answers, '{}'); c jsonb; v_score int; v_ok boolean; v_reasons text[] := '{}'; r jsonb;
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','dispatcher']),
    'qualification is recorded by signed-in platform staff', '42501');
  select * into p from public.merchant_prospects where id = p_id for update;
  perform app_private.require(found, 'prospect not found', '22023');
  perform app_private.require(p.pipeline_stage in ('PROSPECT','INTEREST_RECEIVED','QUALIFIED','INTERVIEWED'), 'prospect is past qualification', '22023');
  perform app_private.require(a ? 'decision_maker' and a ? 'delivery_need' and a ? 'window_fit', 'answers need decision_maker, delivery_need and window_fit', '22023');
  c := jsonb_build_object(
    'decision_maker', coalesce((a->>'decision_maker')::boolean, false),
    'delivery_need', coalesce((a->>'delivery_need')::boolean, false),
    'window_fit', coalesce((a->>'window_fit')::boolean, false),
    'in_service_area', p.postal_code is not null and exists (select 1 from public.territory_service_areas s join public.territories t on t.id = s.territory_id
                                                             where s.postal_code = p.postal_code and t.status in ('pilot','active')),
    'volume_stated', coalesce(p.est_daily_orders, 0) >= 1);
  select count(*) into v_score from jsonb_each(c) e where e.value = 'true'::jsonb;
  if not (c->>'in_service_area')::boolean then v_reasons := array_append(v_reasons, 'outside the pilot service area'); end if;
  if not (c->>'decision_maker')::boolean then v_reasons := array_append(v_reasons, 'contact is not the decision maker'); end if;
  if not (c->>'delivery_need')::boolean then v_reasons := array_append(v_reasons, 'no recurring local delivery need'); end if;
  v_ok := cardinality(v_reasons) = 0 and v_score >= 4;
  if not v_ok and v_score < 4 then v_reasons := array_append(v_reasons, format('score %s of 5 (needs 4)', v_score)); end if;
  r := jsonb_build_object('result', case when v_ok then 'qualified' else 'not_qualified' end, 'score', v_score, 'checks', c,
                          'reasons', to_jsonb(v_reasons), 'current_method', left(a->>'current_method', 200),
                          'recorded_by', (select auth.uid()), 'recorded_at', now());
  update public.merchant_prospects set qualification = r, last_touch_at = now(), updated_at = now() where id = p_id;
  update public.prospect_tasks set status = 'done', closed_at = now(), closed_by = (select auth.uid()), outcome = r->>'result'
   where prospect_id = p_id and kind = 'qualify' and status = 'open';
  insert into public.prospect_activities (prospect_id, kind, note, actor_user_id)
  values (p_id, 'qualification', (r->>'result') || ' (score ' || v_score || ')' ||
          case when cardinality(v_reasons) > 0 then ': ' || array_to_string(v_reasons, '; ') else '' end, (select auth.uid()));
  return r;
end; $$;
revoke all on function public.qualify_prospect(uuid, jsonb) from public, anon;
grant execute on function public.qualify_prospect(uuid, jsonb) to authenticated;

-- Worker (subscriber of prospect.pipeline_changed -> QUALIFIED): the indicative assessment from the pricing engine.
create or replace function public.record_pricing_assessment(p_id uuid, p_assessment jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.merchant_prospects;
begin
  perform app_private.require((select auth.uid()) is null, 'pricing assessments are recorded by the worker', '42501');
  perform app_private.require(p_assessment->>'kind' = 'prospect_pricing_assessment' and p_assessment->>'distanceBasis' = 'planning_band'
                              and jsonb_typeof(p_assessment->'bands') = 'array', 'not a prospect pricing assessment', '22023');
  select * into p from public.merchant_prospects where id = p_id for update;
  perform app_private.require(found, 'prospect not found', '22023');
  if p.qualification->>'result' is distinct from 'qualified' then return 'skipped_not_qualified'; end if;
  if p.pricing_assessment->>'pricingVersion' = p_assessment->>'pricingVersion'
     and p.pricing_assessment->>'compensationVersion' = p_assessment->>'compensationVersion' then return 'unchanged'; end if;
  update public.merchant_prospects set pricing_assessment = p_assessment || jsonb_build_object('assessed_at', now()), updated_at = now() where id = p_id;
  insert into public.prospect_activities (prospect_id, kind, note)
  values (p_id, 'pricing_assessment', format('indicative assessment %s / %s: %s', p_assessment->>'pricingVersion',
          p_assessment->>'compensationVersion', p_assessment->>'recommendation'));
  return 'recorded';
end; $$;

-- Worker (subscriber -> INTEREST_RECEIVED, AT_RISK): a review item holding a draft. Never a notification; never sent.
create or replace function public.record_followup_draft(p_id uuid, p_reason text, p_subject text, p_body text) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.merchant_prospects;
begin
  perform app_private.require((select auth.uid()) is null, 'follow-up drafts are recorded by the worker', '42501');
  perform app_private.require(p_reason in ('interest','at_risk') and length(coalesce(p_subject, '')) between 3 and 200
                              and length(coalesce(p_body, '')) between 10 and 4000, 'invalid draft', '22023');
  select * into p from public.merchant_prospects where id = p_id;
  perform app_private.require(found, 'prospect not found', '22023');
  if exists (select 1 from public.prospect_tasks where prospect_id = p_id and kind = 'review_followup_draft' and status = 'open') then
    return 'skipped_open_draft';
  end if;
  insert into public.prospect_tasks (prospect_id, kind, owner_role, title, detail, due_at, created_by_stage)
  values (p_id, 'review_followup_draft', 'hq', 'Review follow-up draft: ' || p.business_name,
          jsonb_build_object('reason', p_reason, 'subject', p_subject, 'body', p_body, 'sendable', p.consent_to_contact,
                             'delivery', 'none: personalise and send yourself, or discard'), now() + interval '2 days', p.pipeline_stage);
  insert into public.prospect_activities (prospect_id, kind, note)
  values (p_id, 'followup_draft', p_reason || ' draft for review' || case when p.consent_to_contact then '' else ' (no contact consent: do not send)' end);
  return 'recorded';
end; $$;
revoke all on function public.record_pricing_assessment(uuid, jsonb), public.record_followup_draft(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.record_pricing_assessment(uuid, jsonb), public.record_followup_draft(uuid, text, text, text) to service_role;

create or replace function public.close_prospect_task(p_task uuid, p_status text, p_outcome text) returns void
language plpgsql security definer set search_path = '' as $$
declare t public.prospect_tasks;
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform staff only', '42501');
  perform app_private.require(p_status in ('done','cancelled') and length(coalesce(trim(p_outcome), '')) >= 3, 'status done|cancelled and an outcome are required', '22023');
  select * into t from public.prospect_tasks where id = p_task for update;
  perform app_private.require(found and t.status = 'open', 'task is not open', '22023');
  update public.prospect_tasks set status = p_status, closed_at = now(), closed_by = (select auth.uid()), outcome = trim(p_outcome) where id = p_task;
  insert into public.prospect_activities (prospect_id, kind, note, actor_user_id) values (t.prospect_id, 'task', t.kind || ' ' || p_status || ': ' || trim(p_outcome), (select auth.uid()));
end; $$;
revoke all on function public.close_prospect_task(uuid, text, text) from public, anon;
grant execute on function public.close_prospect_task(uuid, text, text) to authenticated;

-- Timer (worker tick, service only): re-derive stages whose facts live elsewhere (organization, agreement, orders, time).
create or replace function public.pipeline_sweep() returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  perform app_private.require((select auth.uid()) is null, 'the pipeline sweep runs as the service only');
  update public.merchant_prospects p set pipeline_checked_at = now()
   where p.converted_organization_id is not null and p.stage <> 'lost'
     and app_private.prospect_pipeline_stage(p) is distinct from p.pipeline_stage;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;
revoke all on function public.pipeline_sweep() from public, anon, authenticated;
grant execute on function public.pipeline_sweep() to service_role;

-- Existing rows: derive once (fires the chain for open prospects, as if each had just entered its stage).
update public.merchant_prospects set pipeline_checked_at = now();

------------------------------------------------------------------------------------------------------------------------
-- WF01: the pipeline as recorded, passive steps (they neither move nor clear the B65 steps).
insert into public.workflow_steps (definition_code, definition_version, seq, step_key, name, source, match_value, kind, automation,
  starts, terminal_status, outcome, waits_for, owner_role, note, advances)
select 'WF01', d.version, m.seq + x.n, x.k, x.name, 'pipeline', x.v, 'state', x.auto, false, null, null, null, x.owner, x.note, false
  from (select version from public.workflow_definitions where code = 'WF01' and status = 'active') d
  cross join lateral (select max(seq) seq from public.workflow_steps s where s.definition_code = 'WF01' and s.definition_version = d.version) m
  cross join (values
    (1, 'pipeline_interest', 'Pipeline: interest received -> qualification task + follow-up draft', 'INTEREST_RECEIVED', 'AUTOMATED_LOCAL', 'ops', 'task and draft are review items; nothing is sent'),
    (2, 'pipeline_qualified', 'Pipeline: qualified -> pricing assessment + interview task', 'QUALIFIED', 'AUTOMATED_LOCAL', 'ops', 'answers are human (qualify_prospect); assessment by the worker'),
    (3, 'pipeline_interviewed', 'Pipeline: interviewed', 'INTERVIEWED', 'ASSISTED', 'hq', 'recorded by a signed-in owner or admin'),
    (4, 'pipeline_pricing_review', 'Pipeline: pricing review task', 'PRICING_REVIEW', 'AUTOMATED_LOCAL', 'hq', null),
    (5, 'pipeline_price_accepted', 'Pipeline: price accepted -> onboarding recommendation + commitment review', 'PRICE_ACCEPTED', 'ASSISTED', 'hq', 'acceptance needs evidence; never automated'),
    (6, 'pipeline_committed', 'Pipeline: pilot committed -> onboarding task', 'PILOT_COMMITTED', 'ASSISTED', 'hq', 'signed reference required'),
    (7, 'pipeline_onboarding', 'Pipeline: onboarding -> activation gates', 'ONBOARDING', 'AUTOMATED_LOCAL', 'ops', null),
    (8, 'pipeline_active', 'Pipeline: active (gates met and first delivery completed)', 'ACTIVE', 'AUTOMATED_LOCAL', 'ops', null),
    (9, 'pipeline_at_risk', 'Pipeline: at risk -> retention review + draft', 'AT_RISK', 'AUTOMATED_LOCAL', 'hq', 'worker sweep'),
    (10, 'pipeline_inactive', 'Pipeline: inactive', 'INACTIVE', 'AUTOMATED_LOCAL', 'hq', 'worker sweep, or lost / declined')
  ) x(n, k, name, v, auto, owner, note)
 where m.seq + x.n <= 99;
