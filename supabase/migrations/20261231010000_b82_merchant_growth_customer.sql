-- B82 merchant growth and customer automation.
--  1. L27: audited evidence entry for legacy merchants (converted before the evidence gates existed); a 9-step lifecycle readout
--     Interest -> Qualification -> Pricing -> Commitment -> Onboarding -> First delivery -> Recurring -> Statement -> Retention.
--  2. Recurring fulfillment: a merchant contract pause skips generation (recorded per date, like holidays and schedule pauses).
--  3. WF22 document expiry: reminder intents (capture-only), eligibility review, automatic restriction, verified renewal.
--  4. Customer support requests with an SLA and an intervention when overdue; replies are in-app (capture-only).
-- Nothing here sends an external message or records commercial evidence on anyone's behalf.
------------------------------------------------------------------------------------------------------------------------
-- 1. Legacy merchant evidence (L27)
create or replace function public.record_legacy_merchant_evidence(p_prospect uuid, p_stage text, p_evidence jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.merchant_prospects; e jsonb := coalesce(p_evidence, '{}'); v_on date;
        v_order text[] := array['PROSPECT','INTERVIEWED','INTERESTED','PRICE_ACCEPTED','PILOT_COMMITTED','ACTIVE'];
        v_prev text;
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin']),
    'legacy commercial evidence is entered by a signed-in platform owner or admin', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_stage in ('INTERVIEWED','INTERESTED','PRICE_ACCEPTED','PILOT_COMMITTED'), 'unknown evidence stage', '22023');
  select * into v from public.merchant_prospects where id = p_prospect for update;
  perform app_private.require(found, 'prospect not found', '22023');
  perform app_private.require(v.converted_organization_id is not null, 'legacy entry is only for merchants already converted; use record_validation_step', '22023');
  perform app_private.require(not v.validation_evidence ? p_stage, p_stage || ' evidence is already recorded', '22023');
  v_prev := v_order[array_position(v_order, p_stage) - 1];
  perform app_private.require(v_prev = 'PROSPECT' or v.validation_evidence ? v_prev, 'record ' || v_prev || ' evidence first (stages in order)', '22023');
  begin v_on := (e->>'occurred_on')::date; exception when others then v_on := null; end;
  perform app_private.require(v_on is not null and v_on <= current_date and v_on >= date '2024-01-01', 'occurred_on (the date it happened) is required', '22023');
  perform app_private.require(length(trim(coalesce(e->>'source_document', ''))) >= 3, 'source_document (where the original evidence is kept) is required', '22023');
  perform app_private.require(case p_stage
      when 'INTERVIEWED' then length(coalesce(e->>'notes', '')) >= 20
      when 'INTERESTED' then length(coalesce(e->>'stated_need', '')) >= 10
      when 'PRICE_ACCEPTED' then coalesce((e->>'price_cents')::int, 0) > 0 and length(coalesce(e->>'accepted_by', '')) >= 2
      when 'PILOT_COMMITTED' then length(coalesce(e->>'signed_ref', '')) >= 3 and length(coalesce(e->>'committed_by', '')) >= 2
    end, 'evidence required for ' || p_stage || ' is missing', '22023');
  update public.merchant_prospects set
    validation_evidence = validation_evidence || jsonb_build_object(p_stage, e || jsonb_build_object('legacy', true, 'evidence_ref', e->>'source_document',
                            'recorded_at', now(), 'recorded_by', (select auth.uid()))),
    validation_stage = case when array_position(v_order, p_stage) > array_position(v_order, validation_stage) then p_stage else validation_stage end
   where id = p_prospect;
  perform app_private.audit(app_private.platform_org_id(), 'prospect.legacy_evidence', 'merchant_prospect', p_prospect::text,
    jsonb_build_object('stage', v.validation_stage), jsonb_build_object('evidence_stage', p_stage, 'occurred_on', v_on, 'source_document', e->>'source_document'));
end; $$;
revoke all on function public.record_legacy_merchant_evidence(uuid, text, jsonb) from public, anon;
grant execute on function public.record_legacy_merchant_evidence(uuid, text, jsonb) to authenticated;

-- 9-step lifecycle readout, every step derived from recorded facts (no step can be marked done by hand here).
create or replace function app_private.merchant_lifecycle_steps(p public.merchant_prospects) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := p.converted_organization_id; a jsonb; v_first timestamptz; v_rec_sched int; v_rec_done int; v_inv timestamptz; v_last timestamptz;
        st jsonb := '[]';
begin
  a := case when v_org is null then null else app_private.prospect_activation(p) end;
  select min(d.created_at) filter (where d.status in ('delivered','settlement_pending','settled','closed')),
         max(d.created_at) filter (where d.status not in ('draft','quoted','cancelled'))
    into v_first, v_last from public.delivery_orders d where v_org is not null and d.organization_id = v_org;
  select count(*) into v_rec_sched from public.recurring_schedules s where v_org is not null and s.organization_id = v_org and s.active;
  select count(*) into v_rec_done from public.recurring_generation_log g join public.delivery_orders d on d.id = g.order_id
   where v_org is not null and g.organization_id = v_org and g.outcome = 'created' and d.status in ('delivered','settlement_pending','settled','closed');
  select min(i.issued_at) into v_inv from public.merchant_invoices i where v_org is not null and i.organization_id = v_org and i.status = 'issued';
  st := jsonb_build_array(
    jsonb_build_object('step', 'interest', 'status', case when p.pipeline_stage <> 'PROSPECT' then 'done' else 'pending' end, 'at', p.created_at, 'evidence', p.source),
    jsonb_build_object('step', 'qualification', 'status', case when p.qualification->>'result' = 'qualified' or p.validation_evidence ? 'INTERVIEWED' then 'done' else 'pending' end,
      'at', coalesce(p.qualification->>'recorded_at', p.validation_evidence #>> '{INTERVIEWED,recorded_at}'), 'legacy', coalesce((p.validation_evidence #>> '{INTERVIEWED,legacy}')::boolean, false)),
    jsonb_build_object('step', 'pricing', 'status', case when p.validation_evidence ? 'PRICE_ACCEPTED' then 'done' else 'pending' end,
      'at', p.validation_evidence #>> '{PRICE_ACCEPTED,recorded_at}', 'legacy', coalesce((p.validation_evidence #>> '{PRICE_ACCEPTED,legacy}')::boolean, false)),
    jsonb_build_object('step', 'commitment', 'status', case when p.validation_evidence ? 'PILOT_COMMITTED' then 'done' else 'pending' end,
      'at', p.validation_evidence #>> '{PILOT_COMMITTED,recorded_at}', 'legacy', coalesce((p.validation_evidence #>> '{PILOT_COMMITTED,legacy}')::boolean, false)),
    jsonb_build_object('step', 'onboarding', 'status', case when coalesce((a->>'eligible')::boolean, false) then 'done' else 'pending' end, 'missing', coalesce(a->'missing', '[]')),
    jsonb_build_object('step', 'first_delivery', 'status', case when v_first is not null then 'done' else 'pending' end, 'at', v_first),
    jsonb_build_object('step', 'recurring', 'status', case when v_rec_done > 0 then 'done' when v_rec_sched > 0 then 'in_progress' else 'pending' end,
      'schedules', v_rec_sched, 'delivered_recurring_orders', v_rec_done),
    jsonb_build_object('step', 'statement', 'status', case when v_inv is not null then 'done' else 'pending' end, 'at', v_inv),
    jsonb_build_object('step', 'retention', 'status', case p.pipeline_stage when 'ACTIVE' then 'done' when 'AT_RISK' then 'at_risk' when 'INACTIVE' then 'lost' else 'pending' end,
      'last_order_at', v_last));
  return st;
end; $$;
revoke all on function app_private.merchant_lifecycle_steps(public.merchant_prospects) from public;

create or replace function public.merchant_lifecycle_board() returns table (prospect_id uuid, business_name text, pipeline_stage text,
  organization_id uuid, steps jsonb, next_step text, legacy_evidence boolean)
language sql stable security definer set search_path = '' as $$
  select p.id, p.business_name, p.pipeline_stage, p.converted_organization_id, s.steps,
         (select x->>'step' from jsonb_array_elements(s.steps) x where x->>'status' <> 'done' limit 1),
         exists (select 1 from jsonb_each(p.validation_evidence) e where (e.value->>'legacy')::boolean)
    from public.merchant_prospects p cross join lateral (select app_private.merchant_lifecycle_steps(p) steps) s
   where app_private.is_platform_role(array['owner','admin','dispatcher']) and p.stage <> 'lost'
   order by p.converted_organization_id is null, p.business_name
$$;
revoke all on function public.merchant_lifecycle_board() from public, anon;
grant execute on function public.merchant_lifecycle_board() to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- 2. Contract pause for recurring fulfillment
create table public.merchant_contract_pauses (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  paused_from date not null,
  paused_until date,
  reason text not null check (length(trim(reason)) between 5 and 500),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  check (paused_until is null or paused_until >= paused_from)
);
create index merchant_contract_pauses_org_idx on public.merchant_contract_pauses(organization_id);
alter table public.merchant_contract_pauses enable row level security;
revoke all on public.merchant_contract_pauses from public, anon, authenticated;
grant select on public.merchant_contract_pauses to authenticated;
create policy merchant_contract_pauses_read on public.merchant_contract_pauses for select to authenticated
  using (app_private.is_org_member(organization_id) or app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

create or replace function public.pause_merchant_contract(p_org uuid, p_from date, p_until date, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']) or app_private.has_org_role(p_org, array['owner','admin']),
    'merchant owner/admin or platform owner/admin only', '42501');
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind = 'merchant'), 'merchant organization not found', '22023');
  perform app_private.require(p_from is not null and p_from >= current_date - 1, 'a pause starts today or later', '22023');
  perform app_private.require(p_until is null or p_until >= p_from, 'pause must end on or after it starts', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a reason is required', '22023');
  insert into public.merchant_contract_pauses (organization_id, paused_from, paused_until, reason, created_by)
  values (p_org, p_from, p_until, trim(p_reason), (select auth.uid())) returning id into v;
  perform app_private.audit(p_org, 'merchant_contract.paused', 'merchant_contract_pause', v::text, null,
    jsonb_build_object('from', p_from, 'until', p_until, 'reason', trim(p_reason)));
  return v;
end; $$;
create or replace function public.end_merchant_contract_pause(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.merchant_contract_pauses;
begin
  select * into v from public.merchant_contract_pauses where id = p_id and ended_at is null for update;
  perform app_private.require(found, 'active pause not found', 'P0002');
  perform app_private.require(app_private.is_platform_role(array['owner','admin']) or app_private.has_org_role(v.organization_id, array['owner','admin']),
    'merchant owner/admin or platform owner/admin only', '42501');
  update public.merchant_contract_pauses set ended_at = now() where id = p_id;
  perform app_private.audit(v.organization_id, 'merchant_contract.resumed', 'merchant_contract_pause', p_id::text, null, '{}');
end; $$;
revoke all on function public.pause_merchant_contract(uuid, date, date, text), public.end_merchant_contract_pause(uuid) from public, anon;
grant execute on function public.pause_merchant_contract(uuid, date, date, text), public.end_merchant_contract_pause(uuid) to authenticated;

alter table public.recurring_generation_log drop constraint recurring_generation_log_outcome_check,
  add constraint recurring_generation_log_outcome_check check (outcome in ('created','skipped_paused','skipped_override','skipped_contract_paused','failed'));

create or replace function app_private.generate_recurring_for(s public.recurring_schedules, p_date date) returns text
language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_outcome text; v_detail text;
begin
  if exists (select 1 from public.recurring_generation_log where schedule_id = s.id and on_date = p_date) then return 'duplicate'; end if;
  if s.paused_from is not null and p_date >= s.paused_from and (s.paused_until is null or p_date <= s.paused_until) then
    v_outcome := 'skipped_paused';
  elsif exists (select 1 from public.merchant_contract_pauses c where c.organization_id = s.organization_id and c.ended_at is null
                  and p_date >= c.paused_from and (c.paused_until is null or p_date <= c.paused_until)) then
    v_outcome := 'skipped_contract_paused';
    select reason into v_detail from public.merchant_contract_pauses c where c.organization_id = s.organization_id and c.ended_at is null
      and p_date >= c.paused_from and (c.paused_until is null or p_date <= c.paused_until) order by c.created_at desc limit 1;
  elsif exists (select 1 from public.recurring_overrides o where o.organization_id = s.organization_id and o.on_date = p_date
                  and (o.schedule_id is null or o.schedule_id = s.id)) then
    v_outcome := 'skipped_override';
    select reason into v_detail from public.recurring_overrides o where o.organization_id = s.organization_id and o.on_date = p_date
      and (o.schedule_id is null or o.schedule_id = s.id) order by o.schedule_id nulls last limit 1;
  else
    begin
      if (select auth.uid()) is null then   -- timer path: attributed to the schedule owner
        perform set_config('app.actor_user_id', coalesce(s.created_by::text, ''), true);
      end if;
      v_order := app_private.create_order_core(s.organization_id,
        s.template || jsonb_build_object('window_start', (p_date + s.window_start_local) at time zone s.timezone,
                                         'window_end', (p_date + s.window_end_local) at time zone s.timezone,
                                         'service_level', 'scheduled', 'recurring_schedule_id', s.id, 'allow_duplicate_reference', true),
        'recurring:' || s.id || ':' || p_date, 'recurring', null);
      v_outcome := 'created';
    exception when others then
      v_outcome := 'failed'; v_detail := left(sqlerrm, 500);
    end;
  end if;
  insert into public.recurring_generation_log (schedule_id, on_date, organization_id, schedule_version, outcome, order_id, detail)
  values (s.id, p_date, s.organization_id, s.version, v_outcome, v_order, v_detail)
  on conflict (schedule_id, on_date) do nothing;
  if not found then return 'duplicate'; end if;
  if v_outcome = 'failed' then
    perform app_private.emit('recurring.generation_failed', s.organization_id, s.id::text,
      jsonb_build_object('on_date', p_date, 'error', v_detail, 'schedule_version', s.version));
  end if;
  return v_outcome;
end; $$;
revoke all on function app_private.generate_recurring_for(public.recurring_schedules, date) from public;

------------------------------------------------------------------------------------------------------------------------
-- 3. WF22 document expiry
create table public.document_expiry_events (
  id bigint generated always as identity primary key,
  courier_user_id uuid not null,
  expires_on date not null,
  kind text not null check (kind in ('reminder_30','reminder_14','reminder_7','reminder_1','restricted','renewed')),
  notification_id uuid,
  created_at timestamptz not null default now(),
  unique (courier_user_id, expires_on, kind)
);
alter table public.document_expiry_events enable row level security;
revoke all on public.document_expiry_events from public, anon, authenticated;
grant select on public.document_expiry_events to authenticated;
create policy document_expiry_events_read on public.document_expiry_events for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

insert into public.notification_templates (code, version, channel, category, subject, body, urgent) values
  ('courier.document_expiry', 1, 'in_app', 'operational', null,
   'Your delivery documents expire on {{date}} ({{days}} days). Upload renewed documents so ops can verify them before then; after that date you will not receive offers.', false),
  ('courier.document_expiry', 1, 'email', 'operational', 'Your RelayGrid documents expire on {{date}}',
   'Your delivery documents expire on {{date}} ({{days}} days). Upload renewed documents so ops can verify them before then; after that date you will not receive offers.', false),
  ('courier.document_restricted', 1, 'in_app', 'operational', null,
   'Your delivery documents expired on {{date}}. You will not receive offers until ops verifies renewed documents.', true)
on conflict do nothing;


-- Timer (worker tick, service only). One reminder per threshold window, never more than one per run; restriction is
-- automatic once the date passes; reinstatement stays a human verification (set_courier_verification).
create or replace function public.document_expiry_sweep(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c record; v_today date := (p_now at time zone 'America/Chicago')::date; v_days int; v_t int; v_n uuid; v_body text;
        v_rem int := 0; v_res int := 0; v_key text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  for c in select cp.user_id, cp.organization_id, cp.eligibility_expires_on exp from public.courier_profiles cp
            where cp.eligibility_expires_on is not null and cp.document_status = 'verified' and cp.status in ('onboarding','active')
            order by cp.user_id for update of cp skip locked loop
    v_days := c.exp - v_today;
    if v_days < 0 then
      update public.courier_profiles set document_status = 'expired' where user_id = c.user_id;   -- WF22 documents_expired signal fires
      select tm.body into v_body from public.notification_templates tm where tm.code = 'courier.document_restricted' and tm.channel = 'in_app' and tm.active order by tm.version desc limit 1;
      v_n := public.capture_notification(jsonb_build_object('organization_id', c.organization_id, 'recipient_user_id', c.user_id, 'category', 'operational',
        'channel', 'in_app', 'template', 'courier.document_restricted', 'template_version', 1, 'urgent', true, 'source_topic', 'document.restricted',
        'body', replace(v_body, '{{date}}', to_char(c.exp, 'YYYY-MM-DD')), 'dedupe_key', 'doc-restricted:' || c.user_id || ':' || c.exp));
      insert into public.document_expiry_events (courier_user_id, expires_on, kind, notification_id) values (c.user_id, c.exp, 'restricted', v_n)
      on conflict do nothing;
      perform app_private.audit(c.organization_id, 'courier.documents_expired_auto', 'courier_profile', c.user_id::text,
        jsonb_build_object('document', 'verified'), jsonb_build_object('document', 'expired', 'expired_on', c.exp));
      perform app_private.wf_signal('document', 'restricted', c.user_id::text, c.organization_id, null, 'doc-restricted:' || c.user_id || ':' || c.exp, jsonb_build_object('expired_on', c.exp));
      v_res := v_res + 1;
      continue;
    end if;
    v_t := case when v_days <= 1 then 1 when v_days <= 7 then 7 when v_days <= 14 then 14 when v_days <= 30 then 30 end;
    continue when v_t is null;
    continue when exists (select 1 from public.document_expiry_events e where e.courier_user_id = c.user_id and e.expires_on = c.exp
                            and e.kind like 'reminder_%' and substring(e.kind from 10)::int <= v_t);   -- this or a tighter reminder sent
    v_key := 'doc-expiry:' || c.user_id || ':' || c.exp || ':' || v_t;
    foreach v_body in array array['in_app','email'] loop
      v_n := public.capture_notification(jsonb_build_object('organization_id', c.organization_id, 'recipient_user_id', c.user_id, 'category', 'operational',
        'channel', v_body, 'template', 'courier.document_expiry', 'template_version', 1, 'source_topic', 'document.expiry_upcoming',
        'subject', (select replace(tm.subject, '{{date}}', to_char(c.exp, 'YYYY-MM-DD')) from public.notification_templates tm
                     where tm.code = 'courier.document_expiry' and tm.channel = v_body and tm.version = 1),
        'body', (select replace(replace(tm.body, '{{date}}', to_char(c.exp, 'YYYY-MM-DD')), '{{days}}', v_days::text) from public.notification_templates tm
                  where tm.code = 'courier.document_expiry' and tm.channel = v_body and tm.version = 1),
        'dedupe_key', v_key || ':' || v_body));
    end loop;
    insert into public.document_expiry_events (courier_user_id, expires_on, kind, notification_id) values (c.user_id, c.exp, 'reminder_' || v_t, v_n);
    perform app_private.wf_signal('document', 'expiry_upcoming', c.user_id::text, c.organization_id, null, v_key, jsonb_build_object('expires_on', c.exp, 'days', v_days));
    perform app_private.wf_signal('document', 'renewal_intent', c.user_id::text, c.organization_id, null, v_key, jsonb_build_object('channels', array['in_app','email']));
    if v_t <= 7 then
      perform app_private.wf_signal('document', 'review_opened', c.user_id::text, c.organization_id, null, v_key, jsonb_build_object('expires_on', c.exp));
    end if;
    v_rem := v_rem + 1;
  end loop;
  return jsonb_build_object('reminders', v_rem, 'restricted', v_res, 'as_of', v_today);
end; $$;
revoke all on function public.document_expiry_sweep(timestamptz) from public, anon, authenticated;
grant execute on function public.document_expiry_sweep(timestamptz) to service_role;

-- A verified renewal before the date (same status, later expiry) also closes WF22.
create or replace function app_private.document_renewed() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.document_status = 'verified' and old.document_status = 'verified' and old.eligibility_expires_on is not null and new.eligibility_expires_on > old.eligibility_expires_on
     and new.verification_source in ('manual','provider','synthetic') then
    insert into public.document_expiry_events (courier_user_id, expires_on, kind) values (new.user_id, old.eligibility_expires_on, 'renewed') on conflict do nothing;
    perform app_private.wf_signal('document', 'renewed', new.user_id::text, new.organization_id, null,
      'doc-renewed:' || new.user_id || ':' || new.eligibility_expires_on, jsonb_build_object('from', old.eligibility_expires_on, 'to', new.eligibility_expires_on));
  end if;
  return new;
end; $$;
revoke all on function app_private.document_renewed() from public;
create trigger courier_profiles_document_renewed after update of eligibility_expires_on on public.courier_profiles
  for each row execute function app_private.document_renewed();

select app_private.wf_redefine('WF22', null, array['document_expiry_sweep','set_courier_verification','courier_candidates (dispatch-time restriction)'], $j$[
  ["threshold","Expiry within 30/14/7/1 days","document","expiry_upcoming","timer","AUTOMATED_LOCAL","S","system",null,null,"B82: worker tick document_expiry_sweep"],
  ["renewal_intent","Renewal reminder captured (in-app, email; never sent externally)","document","renewal_intent","state","AUTOMATED_LOCAL",null,"system"],
  ["eligibility_review","Eligibility review (7 days before)","document","review_opened","state","ASSISTED",null,"ops","Confirm renewal with the courier; verify new documents"],
  ["documents_expired","Documents expired","courier","documents_expired","state","ASSISTED","S","ops","Courier renews documents; ops verifies"],
  ["insurance_expired","Insurance expired","courier","insurance_expired","state","ASSISTED","S","ops","Courier renews insurance; ops verifies"],
  ["restriction","Dispatch restriction","document","restricted","state","AUTOMATED_LOCAL",null,"system",null,null,"expired eligibility excludes the courier from ranking and offers; status set to expired by the sweep"],
  ["renewed","Renewed before expiry (verified)","document","renewed","state","ASSISTED","T","ops",null,"renewed"],
  ["documents_reverified","Documents re-verified","courier","documents_verified","state","ASSISTED","T","ops",null,"reinstated"],
  ["insurance_reverified","Insurance re-verified","courier","insurance_verified","state","ASSISTED","T","ops",null,"reinstated"]]$j$,
  'B82: WF22 reminder timer, renewal intent, eligibility review and automatic restriction implemented');

------------------------------------------------------------------------------------------------------------------------
-- 4. Customer support requests
create table public.support_requests (
  id uuid primary key default gen_random_uuid(),
  requester_user_id uuid not null,
  organization_id uuid not null references public.organizations(id),
  order_id uuid references public.delivery_orders(id),
  category text not null check (category in ('delivery_status','change_request','damage_or_loss','billing','other')),
  priority text not null check (priority in ('normal','urgent')),
  message text not null check (length(trim(message)) between 10 and 2000),
  status text not null default 'open' check (status in ('open','answered','closed')),
  due_at timestamptz not null,
  response text check (response is null or length(trim(response)) between 5 and 2000),
  responded_by uuid, responded_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((status = 'open') = (responded_at is null) or status = 'closed'),
  check ((status = 'closed') = (closed_at is not null))
);
create index support_requests_open_idx on public.support_requests(due_at) where status = 'open';
create index support_requests_requester_idx on public.support_requests(requester_user_id);
create index support_requests_order_idx on public.support_requests(order_id);
create index support_requests_org_idx on public.support_requests(organization_id);
alter table public.support_requests enable row level security;
revoke all on public.support_requests from public, anon, authenticated;
grant select on public.support_requests to authenticated;
create policy support_requests_read on public.support_requests for select to authenticated
  using (requester_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher'])
         or app_private.has_org_role(organization_id, array['owner','admin']));

insert into app_private.settings (key, value) values ('support_sla_minutes', '{"normal":1440,"urgent":120}') on conflict (key) do nothing;

create or replace function public.open_support_request(p_order uuid, p_category text, p_message text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); o public.delivery_orders; v_org uuid; v_id uuid; v_pri text; v_sla jsonb := app_private.setting('support_sla_minutes');
begin
  perform app_private.require(v_uid is not null and app_private.current_user_active(), 'active account required', '42501');
  perform app_private.require(p_category in ('delivery_status','change_request','damage_or_loss','billing','other'), 'unknown category', '22023');
  perform app_private.require(length(trim(coalesce(p_message, ''))) between 10 and 2000, 'describe the request in 10 to 2000 characters', '22023');
  perform app_private.require((select count(*) from public.support_requests where requester_user_id = v_uid and status = 'open') < 5,
    'you already have 5 open requests; we will answer those first', '22023');
  if p_order is not null then
    select * into o from public.delivery_orders where id = p_order;
    perform app_private.require(found and (o.customer_user_id = v_uid or app_private.is_org_member(o.organization_id)), 'order not found', 'P0002');
    v_org := o.organization_id;
  else
    v_org := coalesce((select m.organization_id from public.organization_memberships m join public.organizations g on g.id = m.organization_id
                        where m.user_id = v_uid and m.status = 'active' and g.kind = 'merchant' order by m.created_at limit 1), app_private.platform_org_id());
  end if;
  v_pri := case when p_category = 'damage_or_loss' then 'urgent' else 'normal' end;
  insert into public.support_requests (requester_user_id, organization_id, order_id, category, priority, message, due_at)
  values (v_uid, v_org, p_order, p_category, v_pri, trim(p_message), now() + make_interval(mins => coalesce((v_sla->>v_pri)::int, 1440)))
  returning id into v_id;
  perform app_private.emit('support.request_opened', v_org, v_id::text, jsonb_build_object('category', p_category, 'priority', v_pri, 'order_id', p_order));
  return v_id;
end; $$;
revoke all on function public.open_support_request(uuid, text, text) from public, anon;
grant execute on function public.open_support_request(uuid, text, text) to authenticated;

create or replace function public.respond_support_request(p_id uuid, p_response text, p_close boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.support_requests;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform support staff only', '42501');
  perform app_private.require(length(trim(coalesce(p_response, ''))) between 5 and 2000, 'a response of 5 to 2000 characters is required', '22023');
  select * into r from public.support_requests where id = p_id for update;
  perform app_private.require(found and r.status <> 'closed', 'open support request not found', 'P0002');
  update public.support_requests set status = case when p_close then 'closed' else 'answered' end, response = trim(p_response),
         responded_by = (select auth.uid()), responded_at = now(), closed_at = case when p_close then now() end where id = p_id;
  perform public.capture_notification(jsonb_build_object('organization_id', r.organization_id, 'recipient_user_id', r.requester_user_id,
    'category', 'transactional', 'channel', 'in_app', 'template', 'support.response', 'source_topic', 'support.responded', 'order_id', r.order_id,
    'subject', 'Support reply', 'body', left('RelayGrid support: ' || trim(p_response), 2000), 'dedupe_key', 'support:' || p_id || ':' || extract(epoch from now())::bigint));
  perform app_private.audit(r.organization_id, 'support.responded', 'support_request', p_id::text, jsonb_build_object('status', r.status),
    jsonb_build_object('status', case when p_close then 'closed' else 'answered' end));
end; $$;
revoke all on function public.respond_support_request(uuid, text, boolean) from public, anon;
grant execute on function public.respond_support_request(uuid, text, boolean) to authenticated;

create or replace function public.close_support_request(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.support_requests;
begin
  select * into r from public.support_requests where id = p_id for update;
  perform app_private.require(found and (r.requester_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher'])),
    'support request not found', 'P0002');
  perform app_private.require(r.status <> 'closed', 'already closed', '22023');
  update public.support_requests set status = 'closed', closed_at = now() where id = p_id;
  perform app_private.audit(r.organization_id, 'support.closed', 'support_request', p_id::text, null, '{}');
end; $$;
revoke all on function public.close_support_request(uuid) from public, anon;
grant execute on function public.close_support_request(uuid) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- Interventions: overdue support requests and couriers whose documents expire within 7 days without a renewal.
alter table public.interventions drop constraint interventions_source_check,
  add constraint interventions_source_check check (source in ('worker','outbox','dead_letter','retry','provider','settlement','payout','exception','workflow',
    'sync_conflict','route_economics','routing','evidence','notification','inference','operating_cost','continuity','scheduler','provider_recon','privacy',
    'support','courier_documents'));
alter function app_private.intervention_candidates() rename to intervention_candidates_b81;
create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b81()
  union all
  select 'support', 'support_request', r.id::text, case when r.priority = 'urgent' then 'high' else 'medium' end,
         format('Support request (%s) unanswered past its %s deadline', replace(r.category, '_', ' '), r.priority),
         'A customer or merchant is waiting for an answer', 'dispatcher',
         'Read the request, check the order, and reply from the support queue', 'respond_support_request', array['owner','admin','dispatcher'],
         case when r.priority = 'urgent' then 60 else 240 end, jsonb_build_object('order_id', r.order_id, 'due_at', r.due_at)
    from public.support_requests r where r.status = 'open' and r.due_at < now()
  union all
  select 'courier_documents', 'courier_profile', cp.user_id::text, case when cp.eligibility_expires_on <= current_date + 1 then 'high' else 'medium' end,
         format('Courier documents expire on %s with no verified renewal', cp.eligibility_expires_on),
         'The courier stops receiving offers on that date; capacity drops', 'admin',
         'Confirm renewal with the courier and verify the new documents', 'set_courier_verification', array['owner','admin'], 1440,
         jsonb_build_object('expires_on', cp.eligibility_expires_on)
    from public.courier_profiles cp
   where cp.document_status = 'verified' and cp.status = 'active' and cp.eligibility_expires_on is not null
     and cp.eligibility_expires_on between current_date and current_date + 7
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b81() from public;
