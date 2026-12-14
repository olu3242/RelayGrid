-- B13–B20 platform storage: simulation runs, governed agent history, CRM + merchant interest capture,
-- customer tracking links + feedback + saved addresses, capture-only notifications, founder economics,
-- live command-center metrics, and the evidence-gated pilot readiness register.
-- Invariants enforced here (not in UI): agents cannot record forbidden actions as anything but denied;
-- notifications cannot be "sent" (no such status in the pilot); readiness PASS requires evidence + verifier.

------------------------------------------------------------------------------------------------------------
-- B13 simulation runs (labelled outputs; never mixed with operating data)
------------------------------------------------------------------------------------------------------------
create table public.simulation_runs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  config jsonb not null,
  summary jsonb not null,
  data_label text not null default 'simulated' check (data_label = 'simulated'),
  engine_version text not null,
  created_by uuid references auth.users(id) default auth.uid(),
  created_at timestamptz not null default now()
);
alter table public.simulation_runs enable row level security;
revoke all on public.simulation_runs from anon, authenticated;
grant select on public.simulation_runs to authenticated;
create policy simulation_runs_read on public.simulation_runs for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance','dispatcher']));
create trigger simulation_runs_immutable before update or delete on public.simulation_runs
  for each row execute function app_private.append_only();

create or replace function public.save_simulation_run(p_name text, p_config jsonb, p_summary jsonb, p_engine text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','finance']), 'platform owner/admin/finance only');
  insert into public.simulation_runs (name, config, summary, engine_version, created_by) values (p_name, p_config, p_summary, p_engine, auth.uid())
  returning id into v;
  return v;
end; $$;
revoke all on function public.save_simulation_run(text, jsonb, jsonb, text) from public, anon;
grant execute on function public.save_simulation_run(text, jsonb, jsonb, text) to authenticated;

------------------------------------------------------------------------------------------------------------
-- B15 governed agents
------------------------------------------------------------------------------------------------------------
create table public.agent_definitions (
  code text primary key check (code ~ '^[A-Z]{3,16}$'),
  name text not null, responsibility text not null,
  capabilities text[] not null check (not (capabilities && array['pricing_policy.change','ledger.transfer','payout.execute','agent_policy.modify','dispatch.live'])),
  triggers text[] not null,
  confidence_threshold numeric(3,2) not null check (confidence_threshold between 0 and 1),
  max_cost_cents int not null check (max_cost_cents between 0 and 10000),
  max_retries int not null check (max_retries between 0 and 5),
  policy_version text not null,
  enabled boolean not null default true,          -- kill switch: false = killed
  kill_reason text,
  updated_by uuid, updated_at timestamptz not null default now(),
  check (enabled or kill_reason is not null)
);
alter table public.agent_definitions enable row level security;
revoke all on public.agent_definitions from anon, authenticated;
grant select on public.agent_definitions to authenticated;
create policy agent_definitions_read on public.agent_definitions for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

insert into public.agent_definitions (code,name,responsibility,capabilities,triggers,confidence_threshold,max_cost_cents,max_retries,policy_version) values
 ('ATLAS','Route planning','Propose route plans for ready orders','{read.orders,propose.route_plan}','{order.status_changed,schedule.planning}',0.70,50,2,'agent-policy-v1'),
 ('PULSE','Demand & capacity','Forecast demand and flag capacity gaps','{read.orders,read.couriers,propose.forecast}','{schedule.daily}',0.60,50,2,'agent-policy-v1'),
 ('RELAY','Dispatch coordination','Rank eligible couriers for planned routes','{read.routes,read.couriers,propose.courier_ranking}','{route.planned,offer.expired}',0.75,50,2,'agent-policy-v1'),
 ('GUARDIAN','Policy & risk','Review proposals against hard policy; flag risk','{read.orders,read.exceptions,read.metrics}','{agent.proposal,exception.opened}',0.90,20,1,'agent-policy-v1'),
 ('CLARA','Support','Draft merchant/customer communications (capture-only)','{read.orders,read.exceptions,propose.message_draft}','{exception.opened,order.status_changed}',0.80,30,2,'agent-policy-v1'),
 ('FINN','Financial reconciliation','Check ledger invariants; propose investigations','{read.ledger,propose.reconciliation}','{schedule.daily,settlement.batch}',0.95,20,1,'agent-policy-v1'),
 ('SAGE','Business intelligence','Summarize KPIs for founder briefings','{read.metrics,read.orders,read.ledger}','{schedule.daily,schedule.weekly}',0.60,30,2,'agent-policy-v1'),
 ('NEXUS','Merchant onboarding & retention','Propose follow-ups for prospects and at-risk merchants','{read.prospects,propose.merchant_followup,propose.message_draft}','{schedule.daily,prospect.created}',0.70,30,2,'agent-policy-v1');

create table public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  agent_code text not null references public.agent_definitions(code),
  trigger text not null,
  organization_id uuid references public.organizations(id),
  status text not null check (status in ('proposed','escalated','denied','failed','killed')),
  mode text not null check (mode in ('simulated','live_model')),
  action text,
  capability text,
  confidence numeric(4,3) check (confidence between 0 and 1),
  proposal jsonb,
  evidence text[] not null default '{}',
  denial_reason text,
  attempts int not null default 0 check (attempts between 0 and 6),
  cost_cents int not null default 0 check (cost_cents >= 0),
  started_at timestamptz not null, finished_at timestamptz not null,
  created_at timestamptz not null default now(),
  -- defense in depth: a forbidden action can only ever be stored as denied
  constraint agent_forbidden_actions_denied check (
    action is null or status = 'denied' or split_part(action, '.', 1) || '.' || split_part(action, '.', 2)
      not in ('pricing_policy.change','ledger.transfer','payout.execute','agent_policy.modify','dispatch.live')),
  constraint agent_proposals_need_evidence check (status not in ('proposed','escalated') or cardinality(evidence) > 0)
);
create index agent_runs_agent_idx on public.agent_runs(agent_code, created_at desc);
alter table public.agent_runs enable row level security;
revoke all on public.agent_runs from anon, authenticated;
grant select on public.agent_runs to authenticated;
create policy agent_runs_platform_read on public.agent_runs for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create trigger agent_runs_immutable before update or delete on public.agent_runs for each row execute function app_private.append_only();

create table public.agent_run_reviews (
  id bigint generated always as identity primary key,
  run_id uuid not null references public.agent_runs(id),
  decision text not null check (decision in ('accepted','rejected')),
  note text check (length(note) <= 1000),
  reviewed_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (run_id)
);
alter table public.agent_run_reviews enable row level security;
revoke all on public.agent_run_reviews from anon, authenticated;
grant select on public.agent_run_reviews to authenticated;
create policy agent_run_reviews_read on public.agent_run_reviews for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create trigger agent_run_reviews_immutable before update or delete on public.agent_run_reviews for each row execute function app_private.append_only();

-- Service records runs (the TS runtime decides; the DB re-checks kill switch & capability so a buggy worker cannot launder a run).
create or replace function public.record_agent_run(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare d public.agent_definitions; v_id uuid; v_status text := p->>'status';
begin
  select * into d from public.agent_definitions where code = p->>'agent';
  perform app_private.require(found, 'unknown agent', '22023');
  if not d.enabled and v_status <> 'killed' then
    raise exception 'agent % is killed: run must be recorded as killed', d.code using errcode = '42501';
  end if;
  if v_status in ('proposed','escalated') then
    perform app_private.require((p->>'capability') = any(d.capabilities), format('capability %s not granted to %s', p->>'capability', d.code));
    perform app_private.require((p->>'trigger') = any(d.triggers), 'trigger not subscribed', '22023');
    perform app_private.require(coalesce((p->>'cost_cents')::int, 0) <= d.max_cost_cents, 'agent cost limit exceeded', '22023');
    perform app_private.require(v_status = 'escalated' or (p->>'confidence')::numeric >= d.confidence_threshold,
                                'low-confidence proposal must be escalated', '22023');
  end if;
  insert into public.agent_runs (agent_code, trigger, organization_id, status, mode, action, capability, confidence, proposal, evidence,
                                 denial_reason, attempts, cost_cents, started_at, finished_at)
  values (d.code, p->>'trigger', nullif(p->>'organization_id','')::uuid, v_status, p->>'mode', p->>'action', p->>'capability',
          (p->>'confidence')::numeric, p->'proposal', coalesce(array(select jsonb_array_elements_text(p->'evidence')), '{}'),
          p->>'denial_reason', coalesce((p->>'attempts')::int, 0), coalesce((p->>'cost_cents')::int, 0),
          coalesce((p->>'started_at')::timestamptz, now()), coalesce((p->>'finished_at')::timestamptz, now()))
  returning id into v_id;
  if v_status = 'escalated' then
    perform app_private.emit('agent.escalated', nullif(p->>'organization_id','')::uuid, v_id::text, jsonb_build_object('agent', d.code, 'action', p->>'action'));
  end if;
  return v_id;
end; $$;
revoke all on function public.record_agent_run(jsonb) from public, anon, authenticated;
grant execute on function public.record_agent_run(jsonb) to service_role;

create or replace function public.set_agent_enabled(p_code text, p_enabled boolean, p_reason text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_enabled or length(coalesce(p_reason,'')) >= 5, 'kill reason required', '22023');
  update public.agent_definitions set enabled = p_enabled, kill_reason = case when p_enabled then null else p_reason end,
         updated_by = auth.uid(), updated_at = now() where code = p_code;
  perform app_private.require(found, 'unknown agent', '22023');
  perform app_private.audit(null, case when p_enabled then 'agent.enabled' else 'agent.killed' end, 'agent', p_code, null, jsonb_build_object('reason', p_reason));
end; $$;
revoke all on function public.set_agent_enabled(text, boolean, text) from public, anon;
grant execute on function public.set_agent_enabled(text, boolean, text) to authenticated;

create or replace function public.review_agent_run(p_run uuid, p_decision text, p_note text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.agent_runs;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform staff only');
  select * into r from public.agent_runs where id = p_run;
  perform app_private.require(found and r.status in ('proposed','escalated'), 'only proposals can be reviewed', '22023');
  insert into public.agent_run_reviews (run_id, decision, note, reviewed_by) values (p_run, p_decision, p_note, auth.uid());
  perform app_private.audit(r.organization_id, 'agent.reviewed', 'agent_run', p_run::text, null, jsonb_build_object('decision', p_decision));
end; $$;
revoke all on function public.review_agent_run(uuid, text, text) from public, anon;
grant execute on function public.review_agent_run(uuid, text, text) to authenticated;

------------------------------------------------------------------------------------------------------------
-- B16 CRM & merchant interest capture (no outbound marketing; follow-ups are drafts)
------------------------------------------------------------------------------------------------------------
create table public.merchant_prospects (
  id uuid primary key default gen_random_uuid(),
  business_name text not null check (length(business_name) between 2 and 160),
  contact_name text check (length(contact_name) <= 120),
  contact_email text check (contact_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(contact_email) <= 254),
  contact_phone text check (contact_phone ~ '^\+?[0-9 ()-]{7,20}$'),
  postal_code text check (postal_code ~ '^[0-9]{5}$'),
  category text check (category in ('florist','bakery','restaurant','pharmacy','retail','medical','legal','other')),
  est_daily_orders int check (est_daily_orders between 0 and 10000),
  stage text not null default 'lead' check (stage in ('lead','contacted','qualified','pilot_offered','onboarding','won','lost')),
  source text not null default 'manual' check (source in ('landing','manual','referral')),
  consent_to_contact boolean not null default false,
  message text check (length(message) <= 2000),
  owner_user_id uuid references auth.users(id),
  converted_organization_id uuid references public.organizations(id),
  lost_reason text,
  last_touch_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (stage <> 'won' or converted_organization_id is not null),
  check (stage <> 'lost' or lost_reason is not null)
);
create unique index merchant_prospects_email_open on public.merchant_prospects(lower(contact_email)) where stage not in ('won','lost');
alter table public.merchant_prospects enable row level security;
revoke all on public.merchant_prospects from anon, authenticated;
grant select on public.merchant_prospects to authenticated;
create policy merchant_prospects_read on public.merchant_prospects for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));

create table public.prospect_activities (
  id bigint generated always as identity primary key,
  prospect_id uuid not null references public.merchant_prospects(id) on delete cascade,
  kind text not null check (kind in ('created','stage_changed','note','followup_draft')),
  from_stage text, to_stage text, note text check (length(note) <= 2000),
  actor_user_id uuid, created_at timestamptz not null default now()
);
alter table public.prospect_activities enable row level security;
revoke all on public.prospect_activities from anon, authenticated;
grant select on public.prospect_activities to authenticated;
create policy prospect_activities_read on public.prospect_activities for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger prospect_activities_immutable before update or delete on public.prospect_activities
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();

-- Public landing-page capture. Requires explicit consent; idempotent per open email (no duplicate leads, no enumeration).
create or replace function public.submit_merchant_interest(p jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_email text := lower(trim(p->>'contact_email'));
begin
  perform app_private.require(coalesce((p->>'consent_to_contact')::boolean, false), 'consent to be contacted is required', '22023');
  perform app_private.require((select count(*) from public.merchant_prospects where source = 'landing' and created_at > now() - interval '1 minute') < 30,
                              'too many submissions, try again shortly', '53400');
  insert into public.merchant_prospects (business_name, contact_name, contact_email, contact_phone, postal_code, category, est_daily_orders,
                                         source, consent_to_contact, message)
  values (trim(p->>'business_name'), nullif(trim(p->>'contact_name'),''), v_email, nullif(trim(p->>'contact_phone'),''),
          nullif(p->>'postal_code',''), nullif(p->>'category',''), nullif(p->>'est_daily_orders','')::int, 'landing', true, nullif(p->>'message',''))
  on conflict (lower(contact_email)) where stage not in ('won','lost') do nothing
  returning id into v_id;
  if v_id is not null then
    insert into public.prospect_activities (prospect_id, kind, to_stage, note) values (v_id, 'created', 'lead', 'landing page interest');
    perform app_private.emit('prospect.created', app_private.platform_org_id(), v_id::text, jsonb_build_object('source','landing'));
  end if;
  return 'received';   -- same answer whether new or duplicate (no email enumeration)
end; $$;
revoke all on function public.submit_merchant_interest(jsonb) from public;
grant execute on function public.submit_merchant_interest(jsonb) to anon, authenticated;

create or replace function public.create_prospect(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform staff only');
  insert into public.merchant_prospects (business_name, contact_name, contact_email, contact_phone, postal_code, category, est_daily_orders,
                                         source, consent_to_contact, owner_user_id, message, last_touch_at)
  values (trim(p->>'business_name'), p->>'contact_name', lower(nullif(trim(p->>'contact_email'),'')), nullif(p->>'contact_phone',''),
          nullif(p->>'postal_code',''), nullif(p->>'category',''), nullif(p->>'est_daily_orders','')::int,
          coalesce(p->>'source','manual'), coalesce((p->>'consent_to_contact')::boolean,false), auth.uid(), p->>'message', now())
  returning id into v_id;
  insert into public.prospect_activities (prospect_id, kind, to_stage, actor_user_id) values (v_id, 'created', 'lead', auth.uid());
  return v_id;
end; $$;
revoke all on function public.create_prospect(jsonb) from public, anon;
grant execute on function public.create_prospect(jsonb) to authenticated;

create or replace function public.advance_prospect(p_id uuid, p_stage text, p_note text default null, p_org uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.merchant_prospects;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform staff only');
  select * into r from public.merchant_prospects where id = p_id for update;
  perform app_private.require(found, 'prospect not found', '22023');
  perform app_private.require(r.stage not in ('won','lost'), 'prospect is closed', '22023');
  if p_stage = 'won' then
    perform app_private.require(exists (select 1 from public.organizations o where o.id = p_org and o.kind = 'merchant'),
                                'won requires the converted merchant organization', '22023');
  end if;
  update public.merchant_prospects set stage = p_stage, converted_organization_id = coalesce(p_org, converted_organization_id),
         lost_reason = case when p_stage = 'lost' then p_note else lost_reason end, last_touch_at = now(), updated_at = now()
   where id = p_id;
  insert into public.prospect_activities (prospect_id, kind, from_stage, to_stage, note, actor_user_id)
  values (p_id, 'stage_changed', r.stage, p_stage, p_note, auth.uid());
end; $$;
revoke all on function public.advance_prospect(uuid, text, text, uuid) from public, anon;
grant execute on function public.advance_prospect(uuid, text, text, uuid) to authenticated;

-- Merchant onboarding status is COMPUTED from real records (no checkbox theatre).
create or replace function public.merchant_onboarding_status(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare o public.organizations;
begin
  perform app_private.require(app_private.is_org_member(p_org) or app_private.is_platform_role(array['owner','admin','dispatcher']), 'not permitted');
  select * into o from public.organizations where id = p_org;
  return jsonb_build_object(
    'organization_verified', o.verification_status = 'verified',
    'has_admin', exists (select 1 from public.organization_memberships m where m.organization_id = p_org and m.role in ('owner','admin') and m.status = 'active'),
    'has_dispatcher_or_second_user', (select count(*) from public.organization_memberships m where m.organization_id = p_org and m.status = 'active') >= 2,
    'first_order_submitted', exists (select 1 from public.delivery_orders d where d.organization_id = p_org and d.status not in ('draft','quoted')),
    'first_delivery_completed', exists (select 1 from public.delivery_orders d where d.organization_id = p_org and d.status in ('delivered','settlement_pending','settled','closed')),
    'recurring_schedule', exists (select 1 from public.recurring_schedules r where r.organization_id = p_org));
end; $$;
revoke all on function public.merchant_onboarding_status(uuid) from public, anon;
grant execute on function public.merchant_onboarding_status(uuid) to authenticated;

------------------------------------------------------------------------------------------------------------
-- B17 customer experience: hashed tracking links, feedback, saved addresses
------------------------------------------------------------------------------------------------------------
create table app_private.tracking_links (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  token_hash bytea not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  check (expires_at <= created_at + interval '14 days')
);
create index tracking_links_order_idx on app_private.tracking_links(order_id);

create or replace function app_private.can_manage_order(p_order uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.delivery_orders d where d.id = p_order and (
           app_private.has_org_role(d.organization_id, array['owner','admin','dispatcher'])
        or d.customer_user_id = (select auth.uid())
        or app_private.is_platform_role(array['owner','admin','dispatcher'])))
$$;

create or replace function public.create_tracking_link(p_order uuid, p_ttl_hours int default 72) returns text
language plpgsql security definer set search_path = '' as $$
declare v_token text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  perform app_private.require(app_private.can_manage_order(p_order), 'not permitted');
  perform app_private.require(p_ttl_hours between 1 and 336, 'ttl must be 1..336 hours', '22023');
  insert into app_private.tracking_links (order_id, token_hash, expires_at, created_by)
  values (p_order, extensions.digest(v_token, 'sha256'), now() + make_interval(hours => p_ttl_hours), auth.uid());
  perform app_private.audit((select organization_id from public.delivery_orders where id = p_order), 'tracking_link.created', 'order', p_order::text);
  return v_token;   -- returned once; only the hash is stored
end; $$;
revoke all on function public.create_tracking_link(uuid, int) from public, anon;
grant execute on function public.create_tracking_link(uuid, int) to authenticated;

create or replace function public.revoke_tracking_links(p_order uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform app_private.require(app_private.can_manage_order(p_order), 'not permitted');
  update app_private.tracking_links set revoked_at = now() where order_id = p_order and revoked_at is null;
  get diagnostics n = row_count;
  return n;
end; $$;
revoke all on function public.revoke_tracking_links(uuid) from public, anon;
grant execute on function public.revoke_tracking_links(uuid) to authenticated;

create or replace function app_private.tracking_order(p_token text) returns uuid
language sql stable security definer set search_path = '' as $$
  select l.order_id from app_private.tracking_links l
   where l.token_hash = extensions.digest(coalesce(p_token,''), 'sha256') and l.revoked_at is null and l.expires_at > now()
$$;

-- Anonymous tracking view: status timeline + windows only. No addresses, names, phones or courier identity.
create or replace function public.get_tracking(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_order uuid := app_private.tracking_order(p_token); d public.delivery_orders;
begin
  if v_order is null then return null; end if;
  select * into d from public.delivery_orders where id = v_order;
  return jsonb_build_object(
    'reference', left(d.id::text, 8),
    'merchant', (select o.name from public.organizations o where o.id = d.organization_id),
    'status', d.status,
    'window_start', d.window_start, 'window_end', d.window_end,
    'dropoff_area', d.dropoff_postal_code,
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.created_at) order by e.id)
                            from public.order_events e where e.order_id = d.id and e.event = 'status_changed'
                             and e.to_status not in ('draft','quoted')), '[]'::jsonb),
    'feedback_open', d.status in ('delivered','settlement_pending','settled','closed')
                     and not exists (select 1 from public.delivery_feedback f where f.order_id = d.id));
end; $$;

create table public.delivery_feedback (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.delivery_orders(id) on delete cascade,
  organization_id uuid not null,
  rating int not null check (rating between 1 and 5),
  comment text check (length(comment) <= 1000),
  via text not null check (via in ('tracking_link','customer_account')),
  created_at timestamptz not null default now()
);
alter table public.delivery_feedback enable row level security;
revoke all on public.delivery_feedback from anon, authenticated;
grant select on public.delivery_feedback to authenticated;
create policy delivery_feedback_read on public.delivery_feedback for select to authenticated
  using (app_private.has_org_role(organization_id, array['owner','admin','dispatcher','viewer'])
      or app_private.is_platform_role(array['owner','admin','dispatcher']));
grant execute on function public.get_tracking(text) to anon, authenticated;
revoke all on function public.get_tracking(text) from public;

create or replace function public.submit_delivery_feedback(p_token text, p_rating int, p_comment text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid := app_private.tracking_order(p_token); d public.delivery_orders;
begin
  perform app_private.require(v_order is not null, 'tracking link invalid or expired', '22023');
  select * into d from public.delivery_orders where id = v_order;
  perform app_private.require(d.status in ('delivered','settlement_pending','settled','closed'), 'feedback opens after delivery', '22023');
  insert into public.delivery_feedback (order_id, organization_id, rating, comment, via) values (d.id, d.organization_id, p_rating, p_comment, 'tracking_link');
  if p_rating <= 2 then
    perform app_private.emit('feedback.negative', d.organization_id, d.id::text, jsonb_build_object('rating', p_rating));
  end if;
exception when unique_violation then
  raise exception 'feedback already submitted' using errcode = '23505';
end; $$;
revoke all on function public.submit_delivery_feedback(text, int, text) from public;
grant execute on function public.submit_delivery_feedback(text, int, text) to anon, authenticated;

create table public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  label text not null check (length(label) between 1 and 40),
  address text not null check (length(address) between 5 and 300),
  postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  lat numeric(9,6), lng numeric(9,6),
  instructions text check (length(instructions) <= 500),
  created_at timestamptz not null default now()
);
create index customer_addresses_user_idx on public.customer_addresses(user_id);
alter table public.customer_addresses enable row level security;
revoke all on public.customer_addresses from anon, authenticated;
grant select on public.customer_addresses to authenticated;
create policy customer_addresses_own on public.customer_addresses for select to authenticated
  using (user_id = (select auth.uid()) and app_private.current_user_active());

create or replace function public.save_customer_address(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  perform app_private.require(auth.uid() is not null and app_private.current_user_active(), 'active account required');
  perform app_private.require((select count(*) from public.customer_addresses where user_id = auth.uid()) < 20, 'address book full', '22023');
  insert into public.customer_addresses (user_id, label, address, postal_code, lat, lng, instructions)
  values (auth.uid(), p->>'label', p->>'address', p->>'postal_code', nullif(p->>'lat','')::numeric, nullif(p->>'lng','')::numeric, p->>'instructions')
  returning id into v;
  return v;
end; $$;
create or replace function public.delete_customer_address(p_id uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.customer_addresses where id = p_id and user_id = auth.uid()
$$;
revoke all on function public.save_customer_address(jsonb), public.delete_customer_address(uuid) from public, anon;
grant execute on function public.save_customer_address(jsonb), public.delete_customer_address(uuid) to authenticated;

------------------------------------------------------------------------------------------------------------
-- Notifications: capture-only in the pilot. There is deliberately no 'sent' status.
------------------------------------------------------------------------------------------------------------
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id),
  recipient_user_id uuid references auth.users(id),
  recipient_hint text check (length(recipient_hint) <= 120),
  category text not null check (category in ('transactional','operational','marketing_draft')),
  channel text not null check (channel in ('email','sms','push','in_app')),
  template text not null, subject text check (length(subject) <= 200), body text not null check (length(body) <= 4000),
  status text not null check (status in ('captured','suppressed','draft')),
  suppression_reason text,
  order_id uuid references public.delivery_orders(id) on delete set null,
  source_topic text, dedupe_key text unique,
  created_at timestamptz not null default now(),
  check ((category = 'marketing_draft') = (status = 'draft')),
  check (status <> 'suppressed' or suppression_reason is not null)
);
create index notifications_recipient_idx on public.notifications(recipient_user_id, created_at desc);
alter table public.notifications enable row level security;
revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;
create policy notifications_recipient_read on public.notifications for select to authenticated
  using (recipient_user_id = (select auth.uid()) and status = 'captured');
create policy notifications_platform_read on public.notifications for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger notifications_immutable before update or delete on public.notifications for each row execute function app_private.append_only();

create or replace function public.capture_notification(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_user uuid := nullif(p->>'recipient_user_id','')::uuid; v_channel text := p->>'channel';
        v_prefs jsonb; v_status text; v_reason text;
begin
  perform app_private.require(app_private.setting('notifications_mode') #>> '{}' = 'capture', 'notifications must stay in capture mode in the pilot', '42501');
  if p->>'category' = 'marketing_draft' then v_status := 'draft';
  else
    select notification_prefs into v_prefs from public.profiles where id = v_user;
    if v_user is not null and coalesce((v_prefs->>v_channel)::boolean, true) = false then
      v_status := 'suppressed'; v_reason := format('recipient opted out of %s', v_channel);
    else v_status := 'captured'; end if;
  end if;
  insert into public.notifications (organization_id, recipient_user_id, recipient_hint, category, channel, template, subject, body, status,
                                    suppression_reason, order_id, source_topic, dedupe_key)
  values (nullif(p->>'organization_id','')::uuid, v_user, p->>'recipient_hint', p->>'category', v_channel, p->>'template', p->>'subject',
          p->>'body', v_status, v_reason, nullif(p->>'order_id','')::uuid, p->>'source_topic', p->>'dedupe_key')
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  return coalesce(v_id, (select id from public.notifications where dedupe_key = p->>'dedupe_key'));
end; $$;
revoke all on function public.capture_notification(jsonb) from public, anon, authenticated;
grant execute on function public.capture_notification(jsonb) to service_role;

------------------------------------------------------------------------------------------------------------
-- B19 founder economics + live command-center metrics (computed from records; methodology returned with data)
------------------------------------------------------------------------------------------------------------
create table public.fixed_costs (
  id uuid primary key default gen_random_uuid(),
  label text not null check (length(label) between 2 and 80),
  category text not null check (category in ('software','insurance','vehicle','phone','accounting','legal','marketing','other')),
  monthly_cents int not null check (monthly_cents >= 0),
  active boolean not null default true,
  created_by uuid default auth.uid(), created_at timestamptz not null default now()
);
create table public.founder_targets (
  id boolean primary key default true check (id),
  monthly_income_target_cents int not null check (monthly_income_target_cents >= 0),
  min_cash_reserve_cents int not null check (min_cash_reserve_cents >= 0),
  updated_by uuid, updated_at timestamptz not null default now()
);
insert into public.founder_targets (monthly_income_target_cents, min_cash_reserve_cents) values (650000, 500000);
alter table public.fixed_costs enable row level security;
alter table public.founder_targets enable row level security;
revoke all on public.fixed_costs, public.founder_targets from anon, authenticated;
grant select on public.fixed_costs, public.founder_targets to authenticated;
create policy fixed_costs_finance on public.fixed_costs for select to authenticated using (app_private.is_platform_role(array['owner','finance']));
create policy founder_targets_finance on public.founder_targets for select to authenticated using (app_private.is_platform_role(array['owner','finance']));

create or replace function public.upsert_fixed_cost(p_id uuid, p_label text, p_category text, p_monthly_cents int, p_active boolean default true) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid := p_id;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','finance']), 'platform owner/finance only');
  if v is null then
    insert into public.fixed_costs (label, category, monthly_cents, active, created_by) values (p_label, p_category, p_monthly_cents, p_active, auth.uid()) returning id into v;
  else
    update public.fixed_costs set label = p_label, category = p_category, monthly_cents = p_monthly_cents, active = p_active where id = v;
    perform app_private.require(found, 'fixed cost not found', '22023');
  end if;
  perform app_private.audit(null, 'fixed_cost.saved', 'fixed_cost', v::text, null, jsonb_build_object('monthly_cents', p_monthly_cents, 'active', p_active));
  return v;
end; $$;
create or replace function public.set_founder_targets(p_income_cents int, p_reserve_cents int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner']), 'platform owner only');
  update public.founder_targets set monthly_income_target_cents = p_income_cents, min_cash_reserve_cents = p_reserve_cents, updated_by = auth.uid(), updated_at = now();
  perform app_private.audit(null, 'founder_targets.updated', 'founder_targets', 'singleton', null, jsonb_build_object('income', p_income_cents, 'reserve', p_reserve_cents));
end; $$;
revoke all on function public.upsert_fixed_cost(uuid, text, text, int, boolean), public.set_founder_targets(int, int) from public, anon;
grant execute on function public.upsert_fixed_cost(uuid, text, text, int, boolean), public.set_founder_targets(int, int) to authenticated;

create or replace function public.command_center(p_day date default (now() at time zone 'America/Chicago')::date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_from timestamptz := (p_day::timestamp at time zone 'America/Chicago');
  v_to timestamptz := ((p_day + 1)::timestamp at time zone 'America/Chicago');
  v_mfrom timestamptz := (date_trunc('month', p_day)::timestamp at time zone 'America/Chicago');
  r jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','finance','dispatcher']), 'platform staff only');
  with acct as (
    select l.account_code, sum(l.amount_cents) amt, e.posted_at >= v_from and e.posted_at < v_to as today
      from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
     where e.posted_at >= v_mfrom and e.posted_at < v_to group by 1, 3)
  select jsonb_build_object(
    'day', p_day,
    'data_label', case when exists (select 1 from public.journal_entries where simulated) then 'simulated_ledger' else 'recorded' end,
    'orders', jsonb_build_object(
      'created_today', (select count(*) from public.delivery_orders where created_at >= v_from and created_at < v_to and status not in ('draft','quoted')),
      'delivered_today', (select count(distinct e.order_id) from public.order_events e where e.to_status = 'delivered' and e.created_at >= v_from and e.created_at < v_to),
      'awaiting_planning', (select count(*) from public.delivery_orders where status = 'ready_for_pickup'),
      'in_flight', (select count(*) from public.delivery_orders where status in ('assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff')),
      'on_hold', (select count(*) from public.delivery_orders where status = 'on_hold'),
      'held_for_economics', (select count(*) from public.delivery_orders where status = 'quoted' and hold_reason is not null)),
    'dispatch', jsonb_build_object(
      'routes_unassigned', (select count(*) from public.routes where status in ('planned','offered') and planned_start < v_to),
      'offers_open', (select count(*) from public.route_offers where status = 'open'),
      'offers_expiring_30m', (select count(*) from public.route_offers where status = 'open' and expires_at < now() + interval '30 minutes')),
    'exceptions', jsonb_build_object(
      'open_by_severity', coalesce((select jsonb_object_agg(severity, n) from (select severity, count(*) n from public.exceptions where status in ('open','acknowledged') group by 1) s), '{}'),
      'breaching_sla', (select count(*) from public.exceptions where status in ('open','acknowledged') and due_at < now())),
    'finance_today_cents', jsonb_build_object(
      'revenue', coalesce(-(select sum(amt) from acct where today and account_code = '4000'), 0) - coalesce((select sum(amt) from acct where today and account_code = '4100'), 0),
      'courier_comp', coalesce((select sum(amt) from acct where today and account_code = '5000'), 0),
      'processing_and_insurance', coalesce((select sum(amt) from acct where today and account_code in ('5100','5200')), 0)),
    'finance_mtd_cents', jsonb_build_object(
      'revenue', coalesce(-(select sum(amt) from acct where account_code = '4000'), 0) - coalesce((select sum(amt) from acct where account_code = '4100'), 0),
      'courier_comp', coalesce((select sum(amt) from acct where account_code = '5000'), 0),
      'processing_and_insurance', coalesce((select sum(amt) from acct where account_code in ('5100','5200')), 0),
      'fixed_costs_monthly', coalesce((select sum(monthly_cents) from public.fixed_costs where active), 0),
      'courier_payable_outstanding', coalesce(-(select sum(l.amount_cents) from public.journal_lines l where l.account_code = '2000'), 0)),
    'targets', (select jsonb_build_object('monthly_income_target_cents', monthly_income_target_cents, 'min_cash_reserve_cents', min_cash_reserve_cents) from public.founder_targets),
    'couriers', jsonb_build_object(
      'eligible', (select count(*) from public.courier_profiles cp where app_private.courier_eligible(cp.user_id)),
      'available_today', (select count(distinct a.courier_user_id) from public.courier_availability a where a.during && tstzrange(v_from, v_to))),
    'pipeline', coalesce((select jsonb_object_agg(stage, n) from (select stage, count(*) n from public.merchant_prospects group by 1) p), '{}'),
    'agents', jsonb_build_object(
      'escalations_pending', (select count(*) from public.agent_runs r where r.status = 'escalated' and not exists (select 1 from public.agent_run_reviews v where v.run_id = r.id)),
      'killed', (select count(*) from public.agent_definitions where not enabled)),
    'readiness', coalesce((select jsonb_object_agg(status, n) from (select status, count(*) n from public.readiness_items group by 1) x), '{}'),
    'methodology', jsonb_build_object(
      'revenue', 'credits to 4000 less debits to 4100 posted in the America/Chicago day/month',
      'courier_comp', 'debits to 5000 (accrued at settlement); tips excluded (2300)',
      'contribution', 'revenue - courier_comp - processing_and_insurance; computed client-side from these fields',
      'operating_profit_mtd', 'MTD contribution - active fixed costs (full month, not prorated)',
      'source', 'live database records only; no demonstration fallback')) into r
  from (select 1) one;
  return r;
end; $$;
revoke all on function public.command_center(date) from public, anon;
grant execute on function public.command_center(date) to authenticated;

------------------------------------------------------------------------------------------------------------
-- B20 pilot readiness register: PASS requires evidence and a named verifier; never auto-converted.
------------------------------------------------------------------------------------------------------------
create table public.readiness_items (
  code text primary key check (code ~ '^R[0-9]{2}$'),
  category text not null check (category in ('security','data','operations','finance','courier','merchant','legal','infrastructure','ai')),
  title text not null,
  status text not null default 'NOT_TESTED' check (status in ('PASS','FAIL','BLOCKED','NOT_TESTED','NOT_APPLICABLE')),
  evidence text check (length(evidence) <= 2000),
  evidence_ref text check (length(evidence_ref) <= 300),
  verified_by uuid references auth.users(id), verified_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint readiness_pass_requires_evidence check (status <> 'PASS' or (length(coalesce(evidence,'')) >= 20 and verified_by is not null and verified_at is not null)),
  constraint readiness_na_requires_reason check (status <> 'NOT_APPLICABLE' or length(coalesce(evidence,'')) >= 10)
);
alter table public.readiness_items enable row level security;
revoke all on public.readiness_items from anon, authenticated;
grant select on public.readiness_items to authenticated;
create policy readiness_items_read on public.readiness_items for select to authenticated using (app_private.is_platform_staff());

insert into public.readiness_items (code, category, title) values
 ('R01','security','RLS enabled on every public table; anon has no table privileges'),
 ('R02','security','MFA (aal2) enforced for privileged actions on hosted auth'),
 ('R03','security','Service-role key held only by server runtime; never shipped to clients'),
 ('R04','security','Cross-tenant isolation regression suite passing in CI'),
 ('R05','security','HQ cross-org access scoped, time-boxed, audited'),
 ('R06','data','Hosted migrations applied from supabase/migrations with drift check'),
 ('R07','data','Backups and point-in-time recovery verified by restore drill'),
 ('R08','data','Audit log append-only and retained'),
 ('R09','operations','Order lifecycle golden scenarios G01-G20 passing against hosted staging'),
 ('R10','operations','Exception SLAs staffed with an on-call owner'),
 ('R11','operations','Outbox worker deployed with dead-letter alerting'),
 ('R12','operations','Founder daily run-book rehearsed for one full pilot day'),
 ('R13','finance','Ledger balances and settlement reconciliation verified on staging data'),
 ('R14','finance','Payment processor integrated in test mode with signed webhooks'),
 ('R15','finance','Courier payout provider integrated in test mode; 1099 data captured'),
 ('R16','finance','Pricing v2 validated with at least 3 merchant price conversations'),
 ('R17','courier','Background-check provider integrated (no synthetic verification on hosted)'),
 ('R18','courier','Courier insurance verification process documented and tested'),
 ('R19','courier','Courier agreement (independent contractor terms) reviewed by counsel'),
 ('R20','courier','Courier floors (excl. tips) verified on real offers'),
 ('R21','merchant','Merchant terms of service and liability limits reviewed by counsel'),
 ('R22','merchant','Merchant onboarding completed end-to-end by an anchor merchant'),
 ('R23','legal','Business entity, EIN, commercial auto/cargo insurance in place'),
 ('R24','legal','Privacy policy and data retention policy published'),
 ('R25','infrastructure','Hosted environment provisioned within free/low-cost tiers'),
 ('R26','infrastructure','Error monitoring and uptime checks configured'),
 ('R27','infrastructure','Production secrets in managed secret store; rotation documented'),
 ('R28','ai','Agent kill switch and forbidden-action guard verified on hosted'),
 ('R29','ai','Live-model agent mode evaluated before enablement (currently simulated only)'),
 ('R30','operations','Customer tracking links and notifications verified (capture mode)');

create or replace function public.set_readiness_status(p_code text, p_status text, p_evidence text, p_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare old public.readiness_items;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  select * into old from public.readiness_items where code = p_code for update;
  perform app_private.require(found, 'unknown readiness item', '22023');
  update public.readiness_items set status = p_status, evidence = p_evidence, evidence_ref = p_ref,
         verified_by = case when p_status = 'PASS' then auth.uid() end, verified_at = case when p_status = 'PASS' then now() end,
         updated_at = now() where code = p_code;
  perform app_private.audit(null, 'readiness.updated', 'readiness_item', p_code, jsonb_build_object('status', old.status), jsonb_build_object('status', p_status, 'ref', p_ref));
end; $$;
revoke all on function public.set_readiness_status(text, text, text, text) from public, anon;
grant execute on function public.set_readiness_status(text, text, text, text) to authenticated;
