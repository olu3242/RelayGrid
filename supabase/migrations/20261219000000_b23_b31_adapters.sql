-- Wave C (B23, B26, B28, B30, B31): provider adapters behind governed, auditable records.
-- Nothing here reaches an external provider: payments/payouts stay in simulation, screening is labelled simulated,
-- notifications stay capture-only, and model inference is disabled unless explicitly enabled with a budget.

insert into app_private.settings values
  ('evidence_retention_days', '365', now()),
  ('inference_mode', '"disabled"', now()),                -- disabled | enabled (requires a funded budget row)
  ('notifications_external_delivery', 'false', now())     -- external channels never send in the pilot (D-017/D-018)
on conflict (key) do nothing;

------------------------------------------------------------------------------------------------------------
-- B23 route quality: every route discloses where its distance/duration came from. Courier pay basis never drops.
------------------------------------------------------------------------------------------------------------
alter table public.routes
  add column route_quality text not null default 'APPROXIMATE'
    check (route_quality in ('PROVIDER_VERIFIED','ROAD_NETWORK_LOCAL','APPROXIMATE','SIMULATED','UNAVAILABLE')),
  add column quality_detail jsonb not null default '{}';

create or replace function public.record_route_quality(p_route uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_r public.routes; v_q text := p->>'distance_quality'; v_miles numeric := nullif(p->>'distance_miles','')::numeric;
        v_new numeric; v_detail jsonb;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  perform app_private.require(v_q in ('PROVIDER_VERIFIED','ROAD_NETWORK_LOCAL','APPROXIMATE','SIMULATED','UNAVAILABLE'), 'unknown route quality', '22023');
  perform app_private.require(p ? 'source' and p ? 'computed_at' and p ? 'duration_quality' and p ? 'provider_status' and p ? 'uncertainty_pct',
    'route quality requires source, computed_at, duration_quality, provider_status and uncertainty_pct', '22023');
  perform app_private.require(v_q = 'UNAVAILABLE' or v_miles is not null, 'distance required unless UNAVAILABLE', '22023');
  perform app_private.require(v_q not in ('UNAVAILABLE','APPROXIMATE','SIMULATED') or p ? 'fallback_reason' or v_q = 'APPROXIMATE',
    'non-road quality requires a fallback reason', '22023');
  select * into v_r from public.routes where id = p_route for update;
  perform app_private.require(found, 'route not found', '22023');
  -- Pay basis protection: once offered/assigned, the mileage basis only ever grows. Before dispatch it may grow too,
  -- never shrink below the approximate DB-computed figure (floors are computed on the larger value).
  v_new := greatest(v_r.total_miles, coalesce(v_miles, 0));
  v_detail := p || jsonb_build_object('pay_basis_miles', v_new, 'prior_miles', v_r.total_miles,
                                      'basis_rule', 'pay basis = max(approximate, measured); never reduced');
  update public.routes set route_quality = v_q, quality_detail = v_detail, total_miles = v_new,
         declared_miles = coalesce(v_miles, declared_miles),
         distance_source = case when v_q in ('PROVIDER_VERIFIED','ROAD_NETWORK_LOCAL') then 'provider'
                                when v_q = 'SIMULATED' then 'simulated' else 'approximate' end
   where id = p_route;
  perform app_private.audit(null, 'route.quality_recorded', 'route', p_route::text,
    jsonb_build_object('quality', v_r.route_quality, 'miles', v_r.total_miles), jsonb_build_object('quality', v_q, 'miles', v_new));
  return v_detail;
end; $$;
revoke all on function public.record_route_quality(uuid, jsonb) from public, anon;
grant execute on function public.record_route_quality(uuid, jsonb) to authenticated, service_role;

------------------------------------------------------------------------------------------------------------
-- B26 evidence objects: hashed, private, retention + legal hold, every access logged. Storage bytes live behind
-- the EvidenceStore adapter (local filesystem or private Supabase Storage); D-019 custody rules are unchanged.
------------------------------------------------------------------------------------------------------------
create table public.evidence_objects (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  order_id uuid not null references public.delivery_orders(id),
  backend text not null check (backend in ('local','supabase','s3')),
  storage_path text not null unique check (storage_path ~ '^evidence/[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$'),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content_type text not null check (content_type in ('image/jpeg','image/png','image/webp','image/heic')),
  size_bytes int not null check (size_bytes between 1 and 10485760),
  uploaded_by uuid not null references auth.users(id),
  retention_until date not null,
  legal_hold boolean not null default false,
  legal_hold_reason text,
  status text not null default 'active' check (status in ('active','purged')),
  purged_at timestamptz,
  created_at timestamptz not null default now(),
  check (not legal_hold or length(coalesce(legal_hold_reason,'')) >= 10),
  check ((status = 'purged') = (purged_at is not null)),
  check (not (legal_hold and status = 'purged'))
);
create index evidence_objects_order_idx on public.evidence_objects(order_id);
create index evidence_objects_retention_idx on public.evidence_objects(retention_until) where status = 'active' and not legal_hold;
alter table public.evidence_objects enable row level security;
revoke all on public.evidence_objects from anon, authenticated;
grant select on public.evidence_objects to authenticated;
create policy evidence_objects_read on public.evidence_objects for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = evidence_objects.order_id));

create or replace function app_private.evidence_objects_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'evidence objects are never deleted; purge marks them' using errcode = '42501'; end if;
  if (new.id, new.organization_id, new.order_id, new.backend, new.storage_path, new.sha256, new.content_type, new.size_bytes, new.uploaded_by, new.created_at)
     is distinct from (old.id, old.organization_id, old.order_id, old.backend, old.storage_path, old.sha256, old.content_type, old.size_bytes, old.uploaded_by, old.created_at) then
    raise exception 'evidence object identity is immutable' using errcode = '42501';
  end if;
  if old.status = 'purged' then raise exception 'purged evidence cannot change' using errcode = '42501'; end if;
  return new;
end; $$;
create trigger evidence_objects_guard before update or delete on public.evidence_objects
  for each row execute function app_private.evidence_objects_guard();

create table public.evidence_access_log (
  id bigint generated always as identity primary key,
  object_id uuid not null references public.evidence_objects(id),
  actor_id uuid,
  action text not null check (action in ('upload','view','link_issued','legal_hold','legal_release','purge','reconcile_missing','retention_extend')),
  detail jsonb not null default '{}',
  at timestamptz not null default now()
);
create index evidence_access_log_object_idx on public.evidence_access_log(object_id, at);
alter table public.evidence_access_log enable row level security;
revoke all on public.evidence_access_log from anon, authenticated;
grant select on public.evidence_access_log to authenticated;
create policy evidence_access_log_read on public.evidence_access_log for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger evidence_access_log_immutable before update or delete on public.evidence_access_log
  for each row execute function app_private.append_only();

create or replace function public.register_evidence_object(p_order uuid, p_path text, p_sha256 text, p_content_type text, p_size int, p_backend text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_id uuid; v_uid uuid := coalesce((select auth.uid()), app_private.actor_id());
begin
  perform app_private.require(v_uid is not null, 'uploader identity required', '42501');
  select id into v_id from public.evidence_objects where storage_path = p_path;
  if found then
    perform app_private.require((select sha256 from public.evidence_objects where id = v_id) = p_sha256, 'path already holds different content', '23505');
    return v_id;                                                               -- idempotent re-upload (offline replay)
  end if;
  select * into v_o from public.delivery_orders where id = p_order;
  perform app_private.require(found and ('courier' = any(app_private.order_actor_scopes(v_o)) or 'ops' = any(app_private.order_actor_scopes(v_o))),
    'order not assigned to you', '42501');
  perform app_private.require(p_path like 'evidence/' || v_o.organization_id || '/' || v_o.id || '/%', 'evidence path must be scoped to the order', '22023');
  insert into public.evidence_objects (organization_id, order_id, backend, storage_path, sha256, content_type, size_bytes, uploaded_by, retention_until)
  values (v_o.organization_id, p_order, p_backend, p_path, p_sha256, p_content_type, p_size, v_uid,
          current_date + (app_private.setting('evidence_retention_days') #>> '{}')::int)
  returning id into v_id;
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (v_id, v_uid, 'upload', jsonb_build_object('size', p_size, 'backend', p_backend));
  return v_id;
end; $$;
revoke all on function public.register_evidence_object(uuid, text, text, text, int, text) from public, anon;
grant execute on function public.register_evidence_object(uuid, text, text, text, int, text) to authenticated;

-- Authorize a read: caller must be able to see the order (RLS); every grant is logged. Purged objects are never served.
create or replace function public.authorize_evidence_access(p_path text, p_action text default 'view') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.evidence_objects; v_visible boolean;
begin
  perform app_private.require(p_action in ('view','link_issued'), 'unknown access action', '22023');
  select * into v from public.evidence_objects where storage_path = p_path;
  perform app_private.require(found, 'evidence not found', '42501');
  if (select auth.uid()) is null then v_visible := true;
  else
    select app_private.is_platform_role(array['owner','admin','dispatcher'])
           or exists (select 1 from public.delivery_orders o where o.id = v.order_id
                       and ('courier' = any(app_private.order_actor_scopes(o)) or 'merchant' = any(app_private.order_actor_scopes(o))))
      into v_visible;
  end if;
  perform app_private.require(v_visible, 'evidence not found', '42501');     -- same message: no existence oracle
  perform app_private.require(v.status = 'active', 'evidence purged under retention policy', '22023');
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (v.id, app_private.actor_id(), p_action, '{}');
  return jsonb_build_object('id', v.id, 'backend', v.backend, 'sha256', v.sha256, 'content_type', v.content_type, 'size_bytes', v.size_bytes);
end; $$;
revoke all on function public.authorize_evidence_access(text, text) from public, anon;
grant execute on function public.authorize_evidence_access(text, text) to authenticated, service_role;

create or replace function public.set_evidence_legal_hold(p_object uuid, p_hold boolean, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(coalesce(p_reason,'')) >= 10, 'legal hold changes need a reason (>= 10 chars)', '22023');
  update public.evidence_objects set legal_hold = p_hold, legal_hold_reason = case when p_hold then p_reason else null end where id = p_object and status = 'active';
  perform app_private.require(found, 'active evidence object not found', '22023');
  insert into public.evidence_access_log (object_id, actor_id, action, detail)
  values (p_object, app_private.actor_id(), case when p_hold then 'legal_hold' else 'legal_release' end, jsonb_build_object('reason', p_reason));
  perform app_private.audit(null, case when p_hold then 'evidence.legal_hold' else 'evidence.legal_release' end, 'evidence_object', p_object::text, null,
    jsonb_build_object('reason', p_reason));
end; $$;
revoke all on function public.set_evidence_legal_hold(uuid, boolean, text) from public, anon;
grant execute on function public.set_evidence_legal_hold(uuid, boolean, text) to authenticated;

-- Retention: an object is purgeable only when past retention, not under legal hold, and its order is closed out
-- (no open exception/dispute). The service deletes bytes first, then marks the record purged.
create or replace function public.evidence_retention_candidates(p_as_of date default current_date) returns setof public.evidence_objects
language sql stable security definer set search_path = '' as $$
  select e.* from public.evidence_objects e join public.delivery_orders o on o.id = e.order_id
   where e.status = 'active' and not e.legal_hold and e.retention_until < p_as_of
     and o.status in ('settled','closed','cancelled','returned')
     and not exists (select 1 from public.exceptions x where x.order_id = o.id and x.status not in ('resolved','closed'))
     and ((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin']))
   order by e.retention_until, e.id
$$;
revoke all on function public.evidence_retention_candidates(date) from public, anon;
grant execute on function public.evidence_retention_candidates(date) to authenticated, service_role;

create or replace function public.mark_evidence_purged(p_object uuid, p_as_of date default current_date) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'purge runs in the retention worker only');
  perform app_private.require(exists (select 1 from public.evidence_retention_candidates(p_as_of) c where c.id = p_object),
    'object is not purgeable (retention, legal hold or open case)', '22023');
  update public.evidence_objects set status = 'purged', purged_at = now() where id = p_object;
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (p_object, app_private.actor_id(), 'purge', jsonb_build_object('as_of', p_as_of));
end; $$;
revoke all on function public.mark_evidence_purged(uuid, date) from public, anon, authenticated;
grant execute on function public.mark_evidence_purged(uuid, date) to service_role;

create or replace function public.log_evidence_reconciliation(p_object uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'reconciliation runs in the worker only');
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (p_object, app_private.actor_id(), 'reconcile_missing', p_detail);
  perform app_private.emit('evidence.missing', (select organization_id from public.evidence_objects where id = p_object), p_object::text, p_detail);
end; $$;
revoke all on function public.log_evidence_reconciliation(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.log_evidence_reconciliation(uuid, jsonb) to service_role;

------------------------------------------------------------------------------------------------------------
-- B28 provider-neutral payment / payout lifecycles + courier screening (simulated provider only).
------------------------------------------------------------------------------------------------------------
create table app_private.payment_transitions (from_state text, to_state text, primary key (from_state, to_state));
insert into app_private.payment_transitions values
  ('PENDING','AUTHORIZED'),('PENDING','FAILED'),('AUTHORIZED','CAPTURED'),('AUTHORIZED','FAILED'),
  ('CAPTURED','PARTIALLY_REFUNDED'),('CAPTURED','REFUNDED'),('CAPTURED','DISPUTED'),('CAPTURED','RECONCILED'),
  ('PARTIALLY_REFUNDED','PARTIALLY_REFUNDED'),('PARTIALLY_REFUNDED','REFUNDED'),('PARTIALLY_REFUNDED','DISPUTED'),('PARTIALLY_REFUNDED','RECONCILED'),
  ('DISPUTED','CAPTURED'),('DISPUTED','REFUNDED'),('DISPUTED','PARTIALLY_REFUNDED'),('REFUNDED','RECONCILED');

create table app_private.payout_transitions (from_state text, to_state text, primary key (from_state, to_state));
insert into app_private.payout_transitions values
  ('PENDING','ELIGIBLE'),('PENDING','HELD'),('ELIGIBLE','APPROVED'),('ELIGIBLE','HELD'),('HELD','ELIGIBLE'),
  ('APPROVED','SUBMITTED'),('APPROVED','HELD'),('SUBMITTED','PAID'),('SUBMITTED','FAILED'),('FAILED','ELIGIBLE'),('PAID','RECONCILED');

create table public.payment_intents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  order_id uuid references public.delivery_orders(id),
  provider text not null check (provider in ('simulated')),
  provider_ref text,
  amount_cents int not null check (amount_cents > 0),
  captured_cents int not null default 0 check (captured_cents >= 0),
  refunded_cents int not null default 0 check (refunded_cents >= 0),
  status text not null default 'PENDING' check (status in ('PENDING','AUTHORIZED','CAPTURED','FAILED','REFUNDED','PARTIALLY_REFUNDED','DISPUTED','RECONCILED')),
  idempotency_key text not null unique,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (captured_cents <= amount_cents and refunded_cents <= captured_cents)
);
alter table public.payment_intents enable row level security;
revoke all on public.payment_intents from anon, authenticated;
grant select on public.payment_intents to authenticated;
create policy payment_intents_read on public.payment_intents for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance']) or app_private.has_org_role(organization_id, array['owner','admin','finance']));

create table public.payment_state_events (
  id bigint generated always as identity primary key,
  intent_id uuid not null references public.payment_intents(id),
  from_state text, to_state text not null, amount_cents int, provider_event_id text, actor_id uuid,
  detail jsonb not null default '{}', at timestamptz not null default now(),
  unique (intent_id, provider_event_id)
);
alter table public.payment_state_events enable row level security;
revoke all on public.payment_state_events from anon, authenticated;
grant select on public.payment_state_events to authenticated;
create policy payment_state_events_read on public.payment_state_events for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));
create trigger payment_state_events_immutable before update or delete on public.payment_state_events for each row execute function app_private.append_only();

create or replace function public.create_payment_intent(p_org uuid, p_order uuid, p_amount int, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']), 'finance only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  insert into public.payment_intents (organization_id, order_id, provider, amount_cents, idempotency_key)
  values (p_org, p_order, 'simulated', p_amount, p_key) on conflict (idempotency_key) do nothing returning id into v_id;
  if v_id is null then return (select id from public.payment_intents where idempotency_key = p_key); end if;
  insert into public.payment_state_events (intent_id, from_state, to_state, amount_cents, actor_id) values (v_id, null, 'PENDING', p_amount, app_private.actor_id());
  return v_id;
end; $$;
revoke all on function public.create_payment_intent(uuid, uuid, int, text) from public, anon;
grant execute on function public.create_payment_intent(uuid, uuid, int, text) to authenticated, service_role;

-- Provider events drive the state machine; replays (same provider_event_id) are no-ops. Money amounts are checked.
create or replace function public.apply_payment_transition(p_intent uuid, p_to text, p_amount int, p_provider_event_id text, p_detail jsonb default '{}')
returns text language plpgsql security definer set search_path = '' as $$
declare v public.payment_intents; v_amt int := coalesce(p_amount, 0);
begin
  perform app_private.require((select auth.uid()) is null, 'payment transitions come from verified provider events only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  if exists (select 1 from public.payment_state_events where intent_id = p_intent and provider_event_id = p_provider_event_id) then
    return (select status from public.payment_intents where id = p_intent);
  end if;
  select * into v from public.payment_intents where id = p_intent for update;
  perform app_private.require(found, 'payment intent not found', '22023');
  perform app_private.require(exists (select 1 from app_private.payment_transitions where from_state = v.status and to_state = p_to),
    format('illegal payment transition %s -> %s', v.status, p_to), '22023');
  if p_to = 'CAPTURED' and v.status = 'AUTHORIZED' then
    perform app_private.require(v_amt between 1 and v.amount_cents, 'capture must be within the authorized amount', '22023');
    v.captured_cents := v_amt;
  elsif p_to in ('PARTIALLY_REFUNDED','REFUNDED') then
    perform app_private.require(v_amt >= 1 and v.refunded_cents + v_amt <= v.captured_cents, 'refund exceeds captured amount', '22023');
    v.refunded_cents := v.refunded_cents + v_amt;
    perform app_private.require((p_to = 'REFUNDED') = (v.refunded_cents = v.captured_cents), 'refund state does not match refunded amount', '22023');
  end if;
  update public.payment_intents set status = p_to, captured_cents = v.captured_cents, refunded_cents = v.refunded_cents,
         provider_ref = coalesce(provider_ref, p_detail->>'provider_ref'), updated_at = now() where id = p_intent;
  insert into public.payment_state_events (intent_id, from_state, to_state, amount_cents, provider_event_id, actor_id, detail)
  values (p_intent, v.status, p_to, p_amount, p_provider_event_id, app_private.actor_id(), coalesce(p_detail, '{}'));
  return p_to;
end; $$;
revoke all on function public.apply_payment_transition(uuid, text, int, text, jsonb) from public, anon, authenticated;
grant execute on function public.apply_payment_transition(uuid, text, int, text, jsonb) to service_role;

-- Screening: explicit consent first; the only provider is simulated, and simulated outcomes are named as such.
create table public.screening_checks (
  id uuid primary key default gen_random_uuid(),
  courier_user_id uuid not null references auth.users(id),
  provider text not null check (provider in ('simulated')),
  consent_text_version text not null,
  consented_at timestamptz not null,
  status text not null default 'REQUESTED' check (status in ('REQUESTED','SIMULATED_CLEAR','SIMULATED_CONSIDER','WITHDRAWN','EXPIRED')),
  expires_on date,
  result_note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (status not in ('SIMULATED_CLEAR','SIMULATED_CONSIDER') or expires_on is not null)
);
create unique index screening_checks_one_open on public.screening_checks(courier_user_id) where status = 'REQUESTED';
alter table public.screening_checks enable row level security;
revoke all on public.screening_checks from anon, authenticated;
grant select on public.screening_checks to authenticated;
create policy screening_checks_read on public.screening_checks for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));

create or replace function public.request_screening(p_consent boolean, p_consent_text_version text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_uid uuid := (select auth.uid());
begin
  perform app_private.require(v_uid is not null and exists (select 1 from public.courier_profiles where user_id = v_uid), 'couriers only');
  perform app_private.require(coalesce(p_consent, false), 'screening requires explicit consent', '22023');
  perform app_private.require(length(coalesce(p_consent_text_version,'')) >= 3, 'consent text version required', '22023');
  insert into public.screening_checks (courier_user_id, provider, consent_text_version, consented_at)
  values (v_uid, 'simulated', p_consent_text_version, now()) returning id into v_id;
  perform app_private.audit(null, 'screening.consented', 'screening_check', v_id::text, null, jsonb_build_object('consent_text_version', p_consent_text_version));
  return v_id;
end; $$;
revoke all on function public.request_screening(boolean, text) from public, anon;
grant execute on function public.request_screening(boolean, text) to authenticated;

create or replace function public.withdraw_screening_consent(p_check uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.screening_checks set status = 'WITHDRAWN', updated_at = now()
   where id = p_check and courier_user_id = (select auth.uid()) and status in ('REQUESTED','SIMULATED_CLEAR','SIMULATED_CONSIDER');
  perform app_private.require(found, 'screening not found', '22023');
  perform app_private.audit(null, 'screening.withdrawn', 'screening_check', p_check::text, null, null);
end; $$;
revoke all on function public.withdraw_screening_consent(uuid) from public, anon;
grant execute on function public.withdraw_screening_consent(uuid) to authenticated;

create or replace function public.record_screening_result(p_check uuid, p_result text, p_expires_on date, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'screening results come from the provider adapter only');
  perform app_private.require(p_result in ('SIMULATED_CLEAR','SIMULATED_CONSIDER'), 'only simulated results exist in the pilot', '22023');
  perform app_private.require(p_expires_on > current_date, 'result must carry a future expiry', '22023');
  update public.screening_checks set status = p_result, expires_on = p_expires_on, result_note = p_note, updated_at = now()
   where id = p_check and status = 'REQUESTED';
  perform app_private.require(found, 'no open screening request (consent missing or withdrawn)', '22023');
end; $$;
revoke all on function public.record_screening_result(uuid, text, date, text) from public, anon, authenticated;
grant execute on function public.record_screening_result(uuid, text, date, text) to service_role;

create table public.payout_instructions (
  id uuid primary key default gen_random_uuid(),
  courier_user_id uuid not null references auth.users(id),
  settlement_batch_id uuid references public.settlement_batches(id),
  amount_cents int not null check (amount_cents > 0),
  provider text not null check (provider in ('simulated')),
  provider_ref text,
  status text not null default 'PENDING' check (status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED','PAID','FAILED','RECONCILED')),
  hold_reason text, approved_by uuid, approved_at timestamptz,
  idempotency_key text not null unique,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (status <> 'HELD' or hold_reason is not null),
  check (status not in ('APPROVED','SUBMITTED','PAID','RECONCILED') or approved_by is not null)
);
alter table public.payout_instructions enable row level security;
revoke all on public.payout_instructions from anon, authenticated;
grant select on public.payout_instructions to authenticated;
create policy payout_instructions_read on public.payout_instructions for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','finance']));

create table public.payout_state_events (
  id bigint generated always as identity primary key,
  payout_id uuid not null references public.payout_instructions(id),
  from_state text, to_state text not null, actor_id uuid, reason text, provider_event_id text,
  at timestamptz not null default now(),
  unique (payout_id, provider_event_id)
);
alter table public.payout_state_events enable row level security;
revoke all on public.payout_state_events from anon, authenticated;
grant select on public.payout_state_events to authenticated;
create policy payout_state_events_read on public.payout_state_events for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));
create trigger payout_state_events_immutable before update or delete on public.payout_state_events for each row execute function app_private.append_only();

create or replace function app_private.payout_move(p_id uuid, p_to text, p_reason text, p_event text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  select * into v from public.payout_instructions where id = p_id for update;
  perform app_private.require(found, 'payout not found', '22023');
  perform app_private.require(exists (select 1 from app_private.payout_transitions where from_state = v.status and to_state = p_to),
    format('illegal payout transition %s -> %s', v.status, p_to), '22023');
  update public.payout_instructions set status = p_to, updated_at = now(),
         hold_reason = case when p_to = 'HELD' then p_reason else null end,
         approved_by = case when p_to = 'APPROVED' then app_private.actor_id() when p_to = 'ELIGIBLE' then null else approved_by end,
         approved_at = case when p_to = 'APPROVED' then now() when p_to = 'ELIGIBLE' then null else approved_at end
   where id = p_id;
  insert into public.payout_state_events (payout_id, from_state, to_state, actor_id, reason, provider_event_id)
  values (p_id, v.status, p_to, app_private.actor_id(), p_reason, p_event);
end; $$;
revoke all on function app_private.payout_move(uuid, text, text, text) from public;

-- Eligibility: a payout is HELD (never cancelled: pay already earned is never withheld) when screening is missing/expired.
create or replace function app_private.courier_screening_ok(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.screening_checks s where s.courier_user_id = p_user and s.status = 'SIMULATED_CLEAR'
                  and s.expires_on >= current_date and app_private.setting('payments_mode') = '"simulation"')
$$;

create or replace function public.create_payout_instruction(p_courier uuid, p_amount int, p_batch uuid, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_owed bigint;
begin
  perform app_private.assert_finance_actor();
  select coalesce(-sum(amount_cents), 0) into v_owed from public.journal_lines where account_code = '2000' and courier_user_id = p_courier;
  v_owed := v_owed - coalesce((select sum(amount_cents) from public.payout_instructions where courier_user_id = p_courier
                               and status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0);
  select id into v_id from public.payout_instructions where idempotency_key = p_key;
  if found then return v_id; end if;
  perform app_private.require(p_amount between 1 and v_owed, 'payout exceeds unpaid courier balance', '22023');
  insert into public.payout_instructions (courier_user_id, settlement_batch_id, amount_cents, provider, idempotency_key)
  values (p_courier, p_batch, p_amount, 'simulated', p_key) returning id into v_id;
  insert into public.payout_state_events (payout_id, from_state, to_state, actor_id) values (v_id, null, 'PENDING', app_private.actor_id());
  if app_private.courier_screening_ok(p_courier) then
    perform app_private.payout_move(v_id, 'ELIGIBLE', 'screening valid');
  else
    perform app_private.payout_move(v_id, 'HELD', 'screening missing, withdrawn or expired');
  end if;
  return v_id;
end; $$;
revoke all on function public.create_payout_instruction(uuid, int, uuid, text) from public, anon;
grant execute on function public.create_payout_instruction(uuid, int, uuid, text) to authenticated, service_role;

create or replace function public.release_payout_hold(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(app_private.courier_screening_ok((select courier_user_id from public.payout_instructions where id = p_id)),
    'screening still not valid', '22023');
  perform app_private.payout_move(p_id, 'ELIGIBLE', 'hold released: screening valid');
end; $$;
revoke all on function public.release_payout_hold(uuid) from public, anon;
grant execute on function public.release_payout_hold(uuid) to authenticated, service_role;

create or replace function public.approve_payout(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null, 'payout approval needs a signed-in finance approver');
  perform app_private.assert_finance_actor();
  perform app_private.payout_move(p_id, 'APPROVED', 'approved');
  perform app_private.audit(null, 'payout.approved', 'payout_instruction', p_id::text, null, null);
end; $$;
revoke all on function public.approve_payout(uuid) from public, anon;
grant execute on function public.approve_payout(uuid) to authenticated;

-- Provider side (simulated): submit -> paid/failed. Paid posts the 2000/1000 entry exactly once.
create or replace function public.apply_payout_event(p_id uuid, p_to text, p_provider_event_id text, p_reason text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  perform app_private.require((select auth.uid()) is null, 'payout provider events are service-only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payouts disabled', '55000');
  perform app_private.require(p_to in ('SUBMITTED','PAID','FAILED','RECONCILED'), 'provider events cannot set this state', '22023');
  if exists (select 1 from public.payout_state_events where payout_id = p_id and provider_event_id = p_provider_event_id) then
    return (select status from public.payout_instructions where id = p_id);
  end if;
  perform app_private.payout_move(p_id, p_to, p_reason, p_provider_event_id);
  select * into v from public.payout_instructions where id = p_id;
  if p_to = 'PAID' then
    perform app_private.post_entry('payout_instruction:' || p_id, 'payout', null, 'courier payout (simulated provider)', jsonb_build_array(
      jsonb_build_object('account', '2000', 'amount_cents', v.amount_cents, 'courier_user_id', v.courier_user_id),
      jsonb_build_object('account', '1000', 'amount_cents', -v.amount_cents)));
  end if;
  return p_to;
end; $$;
revoke all on function public.apply_payout_event(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.apply_payout_event(uuid, text, text, text) to service_role;

------------------------------------------------------------------------------------------------------------
-- B31 notifications: templates, explicit channel consent, quiet hours, cost estimate, delivery attempts.
-- External delivery stays disabled (setting + no provider); in-app is the only channel that "delivers".
------------------------------------------------------------------------------------------------------------
create table public.notification_templates (
  code text not null, version int not null check (version >= 1),
  channel text not null check (channel in ('email','sms','push','in_app')),
  category text not null check (category in ('transactional','operational','marketing_draft')),
  subject text, body text not null check (length(body) <= 2000),
  urgent boolean not null default false,          -- urgent operational messages ignore quiet hours
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (code, version, channel)
);
alter table public.notification_templates enable row level security;
revoke all on public.notification_templates from anon, authenticated;
grant select on public.notification_templates to authenticated;
create policy notification_templates_read on public.notification_templates for select to authenticated using (app_private.is_platform_staff());
create trigger notification_templates_immutable before update or delete on public.notification_templates
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();

insert into public.notification_templates (code, version, channel, category, subject, body, urgent) values
  ('order.delivered', 1, 'email', 'transactional', 'Delivered: {{order_ref}}', 'Your delivery {{order_ref}} was delivered at {{time}}.', false),
  ('order.delivered', 1, 'in_app', 'transactional', null, 'Delivery {{order_ref}} delivered at {{time}}.', false),
  ('order.delivered', 1, 'sms', 'transactional', null, 'RelayGrid: {{order_ref}} delivered {{time}}.', false),
  ('order.exception', 1, 'in_app', 'operational', null, 'Delivery {{order_ref}} needs attention: {{reason}}.', true),
  ('order.exception', 1, 'sms', 'operational', null, 'RelayGrid: {{order_ref}} needs attention ({{reason}}).', true),
  ('route.offer', 1, 'push', 'operational', 'New route offer', 'Route offer: {{stops}} stops, {{pay}} guaranteed. Expires {{expires}}.', false),
  ('route.offer', 1, 'in_app', 'operational', null, 'Route offer: {{stops}} stops, {{pay}} guaranteed.', false),
  ('merchant.followup', 1, 'email', 'marketing_draft', 'Following up', 'Draft for founder review only: {{body}}', false);

create table public.notification_consents (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id),
  channel text not null check (channel in ('email','sms','push')),
  granted boolean not null,
  source text not null check (length(source) between 3 and 120),
  recorded_at timestamptz not null default now()
);
create index notification_consents_user_idx on public.notification_consents(user_id, channel, recorded_at desc, id desc);
alter table public.notification_consents enable row level security;
revoke all on public.notification_consents from anon, authenticated;
grant select on public.notification_consents to authenticated;
create policy notification_consents_own on public.notification_consents for select to authenticated
  using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));
create trigger notification_consents_immutable before update or delete on public.notification_consents for each row execute function app_private.append_only();

alter table public.profiles add column quiet_hours jsonb
  check (quiet_hours is null or (quiet_hours->>'start' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and quiet_hours->>'end' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'));

create or replace function public.set_notification_preferences(p_channel_consents jsonb, p_quiet_hours jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); k text; v jsonb;
begin
  perform app_private.require(v_uid is not null, 'sign in required');
  for k, v in select * from jsonb_each(coalesce(p_channel_consents, '{}')) loop
    perform app_private.require(k in ('email','sms','push'), 'unknown channel', '22023');
    insert into public.notification_consents (user_id, channel, granted, source) values (v_uid, k, (v #>> '{}')::boolean, 'self-service preferences');
  end loop;
  update public.profiles set quiet_hours = p_quiet_hours where id = v_uid;
end; $$;
revoke all on function public.set_notification_preferences(jsonb, jsonb) from public, anon;
grant execute on function public.set_notification_preferences(jsonb, jsonb) to authenticated;

-- Consent rule: SMS and push need an explicit latest grant; email defaults to the legacy profile preference.
create or replace function app_private.channel_consented(p_user uuid, p_channel text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case
    when p_channel = 'in_app' then true
    when p_user is null then p_channel = 'email'
    else coalesce((select c.granted from public.notification_consents c where c.user_id = p_user and c.channel = p_channel
                    order by c.recorded_at desc, c.id desc limit 1),
                  case when p_channel = 'email' then coalesce(((select notification_prefs from public.profiles where id = p_user)->>'email')::boolean, true)
                       else false end)
  end
$$;

alter table public.notifications
  add column template_version int,
  add column deliver_after timestamptz,
  add column est_cost_cents int not null default 0 check (est_cost_cents >= 0);

create table public.notification_deliveries (
  id bigint generated always as identity primary key,
  notification_id uuid not null references public.notifications(id),
  attempt int not null check (attempt between 1 and 5),
  outcome text not null check (outcome in ('delivered_in_app','blocked_external_disabled','failed','deferred_quiet_hours')),
  error text, cost_cents int not null default 0,
  at timestamptz not null default now(),
  unique (notification_id, attempt)
);
alter table public.notification_deliveries enable row level security;
revoke all on public.notification_deliveries from anon, authenticated;
grant select on public.notification_deliveries to authenticated;
create policy notification_deliveries_read on public.notification_deliveries for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger notification_deliveries_immutable before update or delete on public.notification_deliveries for each row execute function app_private.append_only();

create or replace function public.capture_notification(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_user uuid := nullif(p->>'recipient_user_id','')::uuid; v_channel text := p->>'channel';
        v_prefs jsonb; v_status text; v_reason text; v_quiet jsonb; v_local time; v_after timestamptz; v_urgent boolean := coalesce((p->>'urgent')::boolean, false);
        v_cost int := case p->>'channel' when 'sms' then 1 else 0 end;   -- estimate in whole cents per message (assumption)
begin
  perform app_private.require(app_private.setting('notifications_mode') #>> '{}' = 'capture', 'notifications must stay in capture mode in the pilot', '42501');
  if p->>'category' = 'marketing_draft' then v_status := 'draft';
  else
    select notification_prefs, quiet_hours into v_prefs, v_quiet from public.profiles where id = v_user;
    if v_user is not null and v_channel in ('email','in_app') and coalesce((v_prefs->>v_channel)::boolean, true) = false then
      v_status := 'suppressed'; v_reason := format('recipient opted out of %s', v_channel);
    elsif not app_private.channel_consented(v_user, v_channel) then
      v_status := 'suppressed'; v_reason := format('no recorded consent for %s', v_channel);
    else
      v_status := 'captured';
      if v_quiet is not null and v_channel in ('sms','push') and not v_urgent then
        v_local := (now() at time zone 'America/Chicago')::time;
        if (v_quiet->>'start')::time > (v_quiet->>'end')::time
             and (v_local >= (v_quiet->>'start')::time or v_local < (v_quiet->>'end')::time)
           or (v_quiet->>'start')::time <= (v_quiet->>'end')::time
             and v_local >= (v_quiet->>'start')::time and v_local < (v_quiet->>'end')::time then
          v_after := ((((now() at time zone 'America/Chicago')::date + case when v_local >= (v_quiet->>'end')::time then 1 else 0 end)
                       + (v_quiet->>'end')::time) at time zone 'America/Chicago');
        end if;
      end if;
    end if;
  end if;
  insert into public.notifications (organization_id, recipient_user_id, recipient_hint, category, channel, template, subject, body, status,
                                    suppression_reason, order_id, source_topic, dedupe_key, template_version, deliver_after, est_cost_cents)
  values (nullif(p->>'organization_id','')::uuid, v_user, p->>'recipient_hint', p->>'category', v_channel, p->>'template', p->>'subject',
          p->>'body', v_status, v_reason, nullif(p->>'order_id','')::uuid, p->>'source_topic', p->>'dedupe_key',
          nullif(p->>'template_version','')::int, v_after, case when v_status = 'captured' then v_cost else 0 end)
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  return coalesce(v_id, (select id from public.notifications where dedupe_key = p->>'dedupe_key'));
end; $$;
revoke all on function public.capture_notification(jsonb) from public, anon, authenticated;
grant execute on function public.capture_notification(jsonb) to service_role;

-- Delivery worker hook: records each attempt. External channels are blocked while the flag is off (always, in the pilot).
create or replace function public.record_notification_attempt(p_notification uuid, p_outcome text, p_error text default null) returns int
language plpgsql security definer set search_path = '' as $$
declare n public.notifications; v_attempt int;
begin
  perform app_private.require((select auth.uid()) is null, 'delivery worker only');
  select * into n from public.notifications where id = p_notification;
  perform app_private.require(found and n.status = 'captured', 'only captured notifications are delivered', '22023');
  perform app_private.require(p_outcome <> 'delivered_in_app' or n.channel = 'in_app', 'only in-app notifications can be delivered in the pilot', '22023');
  perform app_private.require(n.channel = 'in_app' or p_outcome <> 'failed' or app_private.setting('notifications_external_delivery') = 'true',
    'external delivery is disabled', '22023');
  select coalesce(max(attempt), 0) + 1 into v_attempt from public.notification_deliveries where notification_id = p_notification;
  if exists (select 1 from public.notification_deliveries where notification_id = p_notification
              and outcome in ('delivered_in_app','blocked_external_disabled')) then
    return v_attempt - 1;                                                     -- terminal outcome already recorded: idempotent
  end if;
  perform app_private.require(v_attempt <= 5, 'retry limit reached', '22023');
  insert into public.notification_deliveries (notification_id, attempt, outcome, error) values (p_notification, v_attempt, p_outcome, p_error);
  return v_attempt;
end; $$;
revoke all on function public.record_notification_attempt(uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_notification_attempt(uuid, text, text) to service_role;

------------------------------------------------------------------------------------------------------------
-- B30 governed inference: versioned instructions, monthly budget, deterministic fallback, event -> agent matrix.
------------------------------------------------------------------------------------------------------------
alter table public.agent_runs drop constraint agent_runs_mode_check;
alter table public.agent_runs add constraint agent_runs_mode_check check (mode in ('simulated','live_model','deterministic_fallback'));
alter table public.agent_runs add column instruction_version text, add column fallback_reason text, add column event_type text;

create table public.agent_instruction_versions (
  agent_code text not null references public.agent_definitions(code),
  version text not null check (version ~ '^v[0-9]+$'),
  instructions text not null check (length(instructions) between 20 and 8000),
  output_schema jsonb not null,
  status text not null default 'active' check (status in ('active','retired')),
  created_by uuid, created_at timestamptz not null default now(),
  primary key (agent_code, version)
);
create unique index agent_instruction_one_active on public.agent_instruction_versions(agent_code) where status = 'active';
alter table public.agent_instruction_versions enable row level security;
revoke all on public.agent_instruction_versions from anon, authenticated;
grant select on public.agent_instruction_versions to authenticated;
create policy agent_instruction_versions_read on public.agent_instruction_versions for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

create or replace function app_private.agent_instruction_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'instruction versions are retained' using errcode = '42501'; end if;
  if (new.agent_code, new.version, new.instructions, new.output_schema, new.created_at) is distinct from
     (old.agent_code, old.version, old.instructions, old.output_schema, old.created_at) or not (old.status = 'active' and new.status = 'retired') then
    raise exception 'instruction versions are immutable (only active -> retired)' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger agent_instruction_guard before update or delete on public.agent_instruction_versions
  for each row execute function app_private.agent_instruction_guard();

-- Agents can never publish their own instructions (no uncontrolled self-modification): humans only, privileged session.
create or replace function public.publish_agent_instructions(p_agent text, p_version text, p_instructions text, p_schema jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  update public.agent_instruction_versions set status = 'retired' where agent_code = p_agent and status = 'active';
  insert into public.agent_instruction_versions (agent_code, version, instructions, output_schema, created_by)
  values (p_agent, p_version, p_instructions, p_schema, (select auth.uid()));
  perform app_private.audit(null, 'agent.instructions_published', 'agent', p_agent, null, jsonb_build_object('version', p_version));
end; $$;
revoke all on function public.publish_agent_instructions(text, text, text, jsonb) from public, anon;
grant execute on function public.publish_agent_instructions(text, text, text, jsonb) to authenticated;

create table public.inference_budgets (
  period date primary key check (extract(day from period) = 1),
  budget_cents int not null check (budget_cents between 0 and 100000),
  spent_cents int not null default 0 check (spent_cents >= 0),
  approved_by uuid, created_at timestamptz not null default now(),
  check (spent_cents <= budget_cents)
);
alter table public.inference_budgets enable row level security;
revoke all on public.inference_budgets from anon, authenticated;
grant select on public.inference_budgets to authenticated;
create policy inference_budgets_read on public.inference_budgets for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));

create or replace function public.set_inference_budget(p_period date, p_budget_cents int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner']), 'platform owner only');
  perform app_private.assert_privileged_session();
  insert into public.inference_budgets (period, budget_cents, approved_by) values (date_trunc('month', p_period)::date, p_budget_cents, (select auth.uid()))
  on conflict (period) do update set budget_cents = excluded.budget_cents, approved_by = excluded.approved_by;
  perform app_private.audit(null, 'inference.budget_set', 'inference_budget', p_period::text, null, jsonb_build_object('budget_cents', p_budget_cents));
end; $$;
revoke all on function public.set_inference_budget(date, int) from public, anon;
grant execute on function public.set_inference_budget(date, int) to authenticated;

-- Reserve spend before a model call; false = use the deterministic fallback (disabled mode, no budget, or exhausted).
create or replace function public.reserve_inference_spend(p_cents int) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'inference spend is reserved by the agent worker only');
  if app_private.setting('inference_mode') <> '"enabled"' then return false; end if;
  update public.inference_budgets set spent_cents = spent_cents + p_cents
   where period = date_trunc('month', current_date)::date and spent_cents + p_cents <= budget_cents;
  return found;
end; $$;
revoke all on function public.reserve_inference_spend(int) from public, anon, authenticated;
grant execute on function public.reserve_inference_spend(int) to service_role;

create table public.agent_event_routes (
  event_type text primary key check (event_type ~ '^[A-Z_]+$'),
  agent_code text not null references public.agent_definitions(code),
  outcome_measure text not null
);
alter table public.agent_event_routes enable row level security;
revoke all on public.agent_event_routes from anon, authenticated;
grant select on public.agent_event_routes to authenticated;
create policy agent_event_routes_read on public.agent_event_routes for select to authenticated using (app_private.is_platform_staff());
insert into public.agent_event_routes values
  ('ORDER_CREATED','ATLAS','share of ready orders planned within the planning cycle'),
  ('CAPACITY_SHORTAGE','PULSE','forecast gap closed before the window opens'),
  ('DISPATCH_TIMEOUT','RELAY','offers accepted after re-ranking / minutes to acceptance'),
  ('POLICY_EXCEPTION','GUARDIAN','policy violations caught before execution'),
  ('CUSTOMER_ISSUE','CLARA','drafts accepted by a human without edits'),
  ('RECONCILIATION_DIFFERENCE','FINN','differences explained before the batch closes'),
  ('DAILY_OPERATIONS_CLOSED','SAGE','briefings reviewed by the founder'),
  ('MERCHANT_INTEREST_RECEIVED','NEXUS','follow-up drafts approved within 48 h');

update public.agent_definitions d set triggers = array(select distinct unnest(d.triggers || array[r.event_type]) order by 1)
  from public.agent_event_routes r where r.agent_code = d.code;

-- v1 instructions: the human-approved baseline for each agent (output must match the governed proposal schema).
insert into public.agent_instruction_versions (agent_code, version, instructions, output_schema)
select code, 'v1',
  format('You are %s (%s) for a San Antonio courier network. Responsibility: %s. Propose only; never execute. '
         'Use only the capabilities %s. Cite evidence for every claim. If unsure, lower confidence so a human reviews it.',
         code, name, responsibility, array_to_string(capabilities, ', ')),
  '{"type":"object","required":["action","capability","payload","confidence","evidence","estimatedCostCents"],"properties":{"action":{"type":"string","maxLength":80},"capability":{"type":"string"},"confidence":{"type":"number","minimum":0,"maximum":1},"evidence":{"type":"array","minItems":1,"items":{"type":"string","maxLength":500}},"estimatedCostCents":{"type":"integer","minimum":0}}}'::jsonb
from public.agent_definitions;

create or replace function public.record_agent_run(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare d public.agent_definitions; v_id uuid; v_status text := p->>'status';
begin
  select * into d from public.agent_definitions where code = p->>'agent';
  perform app_private.require(found, 'unknown agent', '22023');
  if not d.enabled and v_status <> 'killed' then
    raise exception 'agent % is killed: run must be recorded as killed', d.code using errcode = '42501';
  end if;
  perform app_private.require(p->>'mode' <> 'deterministic_fallback' or length(coalesce(p->>'fallback_reason','')) > 0,
    'fallback runs must state why the model was not used', '22023');
  if v_status in ('proposed','escalated') then
    perform app_private.require((p->>'capability') = any(d.capabilities), format('capability %s not granted to %s', p->>'capability', d.code));
    perform app_private.require((p->>'trigger') = any(d.triggers), 'trigger not subscribed', '22023');
    perform app_private.require(coalesce((p->>'cost_cents')::int, 0) <= d.max_cost_cents, 'agent cost limit exceeded', '22023');
    perform app_private.require(v_status = 'escalated' or (p->>'confidence')::numeric >= d.confidence_threshold,
                                'low-confidence proposal must be escalated', '22023');
  end if;
  insert into public.agent_runs (agent_code, trigger, organization_id, status, mode, action, capability, confidence, proposal, evidence,
                                 denial_reason, attempts, cost_cents, started_at, finished_at, instruction_version, fallback_reason, event_type)
  values (d.code, p->>'trigger', nullif(p->>'organization_id','')::uuid, v_status, p->>'mode', p->>'action', p->>'capability',
          (p->>'confidence')::numeric, p->'proposal', coalesce(array(select jsonb_array_elements_text(p->'evidence')), '{}'),
          p->>'denial_reason', coalesce((p->>'attempts')::int, 0), coalesce((p->>'cost_cents')::int, 0),
          coalesce((p->>'started_at')::timestamptz, now()), coalesce((p->>'finished_at')::timestamptz, now()),
          p->>'instruction_version', p->>'fallback_reason', p->>'event_type')
  returning id into v_id;
  if v_status = 'escalated' then
    perform app_private.emit('agent.escalated', nullif(p->>'organization_id','')::uuid, v_id::text, jsonb_build_object('agent', d.code, 'action', p->>'action'));
  end if;
  return v_id;
end; $$;
revoke all on function public.record_agent_run(jsonb) from public, anon, authenticated;
grant execute on function public.record_agent_run(jsonb) to service_role;
