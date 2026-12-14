-- B04: identity lifecycle, invitations, suspension, privileged-session (MFA) gate, persona workspaces,
-- platform settings, actor attribution and transactional outbox shared by later batches.

-- Platform settings (hosted defaults are the safe ones; local seed relaxes explicitly).
create table app_private.settings (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
insert into app_private.settings values
  ('enforce_mfa_for_privileged', 'true', now()),
  ('dispatch_mode', '"simulation"', now()),              -- simulation | live (live requires certification)
  ('payments_mode', '"simulation"', now()),              -- simulation only until certified
  ('notifications_mode', '"capture"', now()),            -- capture: never sent externally
  ('allow_synthetic_verification', 'false', now());      -- local seed only may enable

create or replace function app_private.setting(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$ select value from app_private.settings where key = p_key $$;
revoke all on function app_private.setting(text) from public;
grant execute on function app_private.setting(text) to authenticated, service_role;

-- Actor = JWT subject, or the server-asserted actor for trusted service-role writes.
create or replace function app_private.actor_id() returns uuid
language sql stable set search_path = '' as $$
  select coalesce((select auth.uid()), nullif(current_setting('app.actor_user_id', true), '')::uuid)
$$;
grant execute on function app_private.actor_id() to authenticated, service_role;

-- Transactional outbox: domain events written in the same transaction as state changes.
create table app_private.outbox (
  id bigint generated always as identity primary key,
  topic text not null,
  organization_id uuid,
  aggregate_id text,
  payload jsonb not null default '{}',
  correlation_id uuid,
  status text not null default 'pending' check (status in ('pending','processing','done','dead')),
  attempts int not null default 0,
  max_attempts int not null default 8,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index outbox_pending_idx on app_private.outbox(next_attempt_at) where status = 'pending';

create or replace function app_private.emit(p_topic text, p_org uuid, p_aggregate text, p_payload jsonb, p_correlation uuid default null)
returns void language sql security definer set search_path = '' as $$
  insert into app_private.outbox (topic, organization_id, aggregate_id, payload, correlation_id)
  values (p_topic, p_org, p_aggregate, coalesce(p_payload, '{}'), p_correlation);
$$;
revoke all on function app_private.emit(text, uuid, text, jsonb, uuid) from public;

-- Worker contract: claim with SKIP LOCKED, complete or fail with exponential backoff, dead-letter at max.
create or replace function app_private.outbox_claim(p_limit int default 20)
returns setof app_private.outbox language sql security definer set search_path = '' as $$
  update app_private.outbox o set status = 'processing', attempts = o.attempts + 1
  where o.id in (select id from app_private.outbox where status = 'pending' and next_attempt_at <= now()
                 order by id limit p_limit for update skip locked)
  returning o.*;
$$;
create or replace function app_private.outbox_complete(p_id bigint) returns void
language sql security definer set search_path = '' as $$
  update app_private.outbox set status = 'done', processed_at = now(), last_error = null where id = p_id and status = 'processing';
$$;
create or replace function app_private.outbox_fail(p_id bigint, p_error text) returns void
language sql security definer set search_path = '' as $$
  update app_private.outbox set
    status = case when attempts >= max_attempts then 'dead' else 'pending' end,
    last_error = left(p_error, 2000),
    next_attempt_at = now() + make_interval(secs => least(3600, (2 ^ attempts)::int * 5))
  where id = p_id and status = 'processing';
$$;
revoke all on function app_private.outbox_claim(int), app_private.outbox_complete(bigint), app_private.outbox_fail(bigint, text) from public;
grant execute on function app_private.outbox_claim(int), app_private.outbox_complete(bigint), app_private.outbox_fail(bigint, text) to service_role;

-- Identity lifecycle columns
alter table public.profiles
  add column phone text check (phone is null or phone ~ '^\+?[0-9 ()-]{7,20}$'),
  add column account_status text not null default 'active' check (account_status in ('active','suspended')),
  add column suspended_reason text,
  add column onboarding_completed_at timestamptz,
  add column notification_prefs jsonb not null default '{"email": true, "sms": false, "in_app": true}';
alter table public.organizations
  add column status text not null default 'active' check (status in ('active','suspended')),
  add column verification_status text not null default 'unverified'
    check (verification_status in ('unverified','pending','verified','rejected'));
alter table public.organization_memberships
  add column status text not null default 'active' check (status in ('active','suspended')),
  add column invited_by uuid references auth.users(id) on delete set null,
  add column updated_at timestamptz not null default now();
create trigger organization_memberships_touch before update on public.organization_memberships
  for each row execute function app_private.touch_updated_at();

-- Authorization helpers now require active account, active membership and active org.
create or replace function app_private.current_user_active() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.account_status = 'active');
$$;
create or replace function app_private.is_org_member(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.current_user_active() and exists (
    select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where m.organization_id = p_org and m.user_id = (select auth.uid()) and m.status = 'active' and o.status = 'active');
$$;
create or replace function app_private.has_org_role(p_org uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.current_user_active() and exists (
    select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where m.organization_id = p_org and m.user_id = (select auth.uid()) and m.status = 'active'
      and o.status = 'active' and m.role = any(p_roles));
$$;
create or replace function app_private.is_platform_staff()
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.current_user_active() and exists (
    select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where o.kind = 'platform' and m.user_id = (select auth.uid()) and m.role in ('owner','admin') and m.status = 'active');
$$;
create or replace function app_private.is_platform_role(p_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.current_user_active() and exists (
    select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where o.kind = 'platform' and m.user_id = (select auth.uid()) and m.role = any(p_roles) and m.status = 'active');
$$;
create or replace function app_private.platform_org_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select id from public.organizations where kind = 'platform' order by created_at limit 1
$$;
revoke all on function app_private.current_user_active(), app_private.is_platform_role(text[]), app_private.platform_org_id() from public;
grant execute on function app_private.current_user_active(), app_private.is_platform_role(text[]), app_private.platform_org_id()
  to authenticated, service_role;

-- Privileged-session gate: admin/financial/HQ commands require MFA (aal2) when enforcement is on.
create or replace function app_private.assert_privileged_session() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null then return; end if;   -- trusted service-role path
  if coalesce((app_private.setting('enforce_mfa_for_privileged'))::boolean, true)
     and coalesce((select auth.jwt()) ->> 'aal', 'aal1') <> 'aal2' then
    raise exception 'multi-factor authentication (aal2) required for this action' using errcode = '42501';
  end if;
end; $$;
revoke all on function app_private.assert_privileged_session() from public;
grant execute on function app_private.assert_privileged_session() to authenticated, service_role;

create or replace function app_private.require(p_cond boolean, p_message text, p_code text default '42501') returns void
language plpgsql set search_path = '' as $$
begin if p_cond is not true then raise exception '%', p_message using errcode = p_code; end if; end; $$;
grant execute on function app_private.require(boolean, text, text) to authenticated, service_role;

-- HQ access now requires a privileged session.
create or replace function public.request_hq_access(p_organization_id uuid, p_reason text, p_minutes int default 60)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_uid uuid := (select auth.uid());
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_staff(), 'platform staff only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_minutes between 5 and 480, 'access window must be 5..480 minutes', '22023');
  insert into public.hq_access_grants (organization_id, granted_to, reason, expires_at)
  values (p_organization_id, v_uid, trim(p_reason), now() + make_interval(mins => p_minutes)) returning id into v_id;
  insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, after_data)
  values (p_organization_id, v_uid, 'hq_access.granted', 'hq_access_grant', v_id::text,
          jsonb_build_object('reason', trim(p_reason), 'minutes', p_minutes));
  return v_id;
end; $$;

-- Platform-level audit (organization_id null) visible to platform staff.
create policy audit_events_platform_read on public.audit_events for select to authenticated
  using (audit_events.organization_id is null and app_private.is_platform_staff());

create or replace function app_private.audit(p_org uuid, p_action text, p_entity text, p_entity_id text,
                                             p_before jsonb default null, p_after jsonb default null)
returns void language sql security definer set search_path = '' as $$
  insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (p_org, app_private.actor_id(), p_action, p_entity, p_entity_id, p_before, p_after);
$$;
revoke all on function app_private.audit(uuid, text, text, text, jsonb, jsonb) from public;

-- Invitations (only a SHA-256 of the token is stored; the raw token is returned once).
create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  email text not null check (email ~* '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  role text not null check (role in ('owner','admin','dispatcher','courier','finance','viewer')),
  token_hash text not null unique,
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_at timestamptz, accepted_by uuid references auth.users(id) on delete set null,
  revoked_at timestamptz
);
create unique index invitations_open_unique on public.invitations(organization_id, lower(email))
  where accepted_at is null and revoked_at is null;
alter table public.invitations enable row level security;
revoke all on public.invitations from anon, authenticated;
grant select (id, organization_id, email, role, invited_by, created_at, expires_at, accepted_at, revoked_at)
  on public.invitations to authenticated;
create policy invitations_admin_read on public.invitations for select to authenticated
  using (app_private.has_org_role(invitations.organization_id, array['owner','admin']));
create policy invitations_invitee_read on public.invitations for select to authenticated
  using (lower(invitations.email) = lower(coalesce((select auth.jwt()) ->> 'email', '')));

create or replace function public.create_invitation(p_org uuid, p_email text, p_role text, p_days int default 7)
returns text language plpgsql security definer set search_path = '' as $$
declare v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
        v_id uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']), 'only owners and admins can invite');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_role <> 'owner' or app_private.has_org_role(p_org, array['owner']), 'only owners can invite owners');
  perform app_private.require(p_days between 1 and 30, 'invitation validity must be 1..30 days', '22023');
  update public.invitations set revoked_at = now()
   where organization_id = p_org and lower(email) = lower(trim(p_email)) and accepted_at is null and revoked_at is null
     and expires_at <= now();
  insert into public.invitations (organization_id, email, role, token_hash, invited_by, expires_at)
  values (p_org, lower(trim(p_email)), p_role, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
          (select auth.uid()), now() + make_interval(days => p_days))
  returning id into v_id;
  perform app_private.audit(p_org, 'invitation.created', 'invitation', v_id::text, null,
                            jsonb_build_object('email', lower(trim(p_email)), 'role', p_role));
  perform app_private.emit('invitation.created', p_org, v_id::text, jsonb_build_object('email', lower(trim(p_email)), 'role', p_role));
  return v_token;
end; $$;

create or replace function public.accept_invitation(p_token text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_inv public.invitations; v_uid uuid := (select auth.uid()); v_email text;
begin
  perform app_private.require(v_uid is not null and app_private.current_user_active(), 'active account required');
  select * into v_inv from public.invitations where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') for update;
  perform app_private.require(found and v_inv.revoked_at is null and v_inv.accepted_at is null, 'invitation not valid', '22023');
  perform app_private.require(v_inv.expires_at > now(), 'invitation expired', '22023');
  select lower(email) into v_email from auth.users where id = v_uid;
  perform app_private.require(v_email = v_inv.email, 'invitation was issued to a different email address');
  perform app_private.require(not exists (select 1 from public.organization_memberships
                              where organization_id = v_inv.organization_id and user_id = v_uid), 'already a member', '23505');
  insert into public.organization_memberships (organization_id, user_id, role, invited_by)
  values (v_inv.organization_id, v_uid, v_inv.role, v_inv.invited_by);
  update public.invitations set accepted_at = now(), accepted_by = v_uid where id = v_inv.id;
  perform app_private.audit(v_inv.organization_id, 'invitation.accepted', 'invitation', v_inv.id::text);
  return v_inv.organization_id;
end; $$;

create or replace function public.revoke_invitation(p_invitation uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select organization_id into v_org from public.invitations where id = p_invitation;
  perform app_private.require(v_org is not null and app_private.has_org_role(v_org, array['owner','admin']), 'not permitted');
  update public.invitations set revoked_at = now() where id = p_invitation and revoked_at is null and accepted_at is null;
  perform app_private.audit(v_org, 'invitation.revoked', 'invitation', p_invitation::text);
end; $$;

-- Membership administration (owners manage everyone; admins manage non-owners; all audited by trigger).
create or replace function app_private.assert_can_manage_member(p_org uuid, p_user uuid) returns public.organization_memberships
language plpgsql security definer set search_path = '' as $$
declare v_m public.organization_memberships;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']), 'only owners and admins can manage members');
  perform app_private.assert_privileged_session();
  select * into v_m from public.organization_memberships where organization_id = p_org and user_id = p_user for update;
  perform app_private.require(found, 'membership not found', 'P0002');
  perform app_private.require(v_m.role <> 'owner' or app_private.has_org_role(p_org, array['owner']), 'only owners can manage owners');
  return v_m;
end; $$;
revoke all on function app_private.assert_can_manage_member(uuid, uuid) from public;

create or replace function public.set_member_role(p_org uuid, p_user uuid, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.assert_can_manage_member(p_org, p_user);
  perform app_private.require(p_role <> 'owner' or app_private.has_org_role(p_org, array['owner']), 'only owners can grant owner');
  update public.organization_memberships set role = p_role where organization_id = p_org and user_id = p_user;
end; $$;

create or replace function public.set_member_status(p_org uuid, p_user uuid, p_status text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(p_user <> (select auth.uid()), 'cannot change your own membership status');
  perform app_private.assert_can_manage_member(p_org, p_user);
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'reason required', '22023');
  update public.organization_memberships set status = p_status where organization_id = p_org and user_id = p_user;
  perform app_private.audit(p_org, 'membership.status.' || p_status, 'organization_membership', p_user::text, null,
                            jsonb_build_object('reason', trim(p_reason)));
end; $$;

create or replace function public.remove_member(p_org uuid, p_user uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_user <> (select auth.uid()) then perform app_private.assert_can_manage_member(p_org, p_user);
  else perform app_private.require(app_private.is_org_member(p_org), 'not a member'); end if;
  delete from public.organization_memberships where organization_id = p_org and user_id = p_user;
end; $$;

-- Platform account suspension / reactivation.
create or replace function public.set_account_status(p_user uuid, p_status text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_before text;
begin
  perform app_private.require(app_private.is_platform_staff(), 'platform staff only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_user <> (select auth.uid()), 'cannot change your own account status');
  perform app_private.require(p_status in ('active','suspended') and length(trim(coalesce(p_reason,''))) >= 5,
                              'valid status and reason required', '22023');
  select account_status into v_before from public.profiles where id = p_user for update;
  perform app_private.require(found, 'account not found', 'P0002');
  update public.profiles set account_status = p_status,
         suspended_reason = case when p_status = 'suspended' then trim(p_reason) end where id = p_user;
  perform app_private.audit(null, 'account.status.' || p_status, 'profile', p_user::text,
                            jsonb_build_object('status', v_before), jsonb_build_object('status', p_status, 'reason', trim(p_reason)));
end; $$;

create or replace function public.set_organization_verification(p_org uuid, p_status text, p_note text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_staff(), 'platform staff only');
  perform app_private.assert_privileged_session();
  update public.organizations set verification_status = p_status where id = p_org;
  perform app_private.audit(p_org, 'organization.verification.' || p_status, 'organization', p_org::text, null,
                            jsonb_build_object('note', p_note));
end; $$;

-- Self-service profile & onboarding.
create or replace function public.update_my_profile(p_display_name text, p_phone text, p_notification_prefs jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null, 'authentication required');
  update public.profiles set
    display_name = coalesce(nullif(trim(p_display_name), ''), display_name),
    phone = coalesce(nullif(trim(p_phone), ''), phone),
    notification_prefs = case when p_notification_prefs is null then notification_prefs
                              else notification_prefs || (select jsonb_object_agg(k, v) from jsonb_each(p_notification_prefs) e(k, v)
                                                          where k in ('email','sms','in_app') and jsonb_typeof(v) = 'boolean') end
  where id = (select auth.uid());
end; $$;

create or replace function public.complete_onboarding()
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(exists (select 1 from public.profiles where id = (select auth.uid())
                                      and display_name is not null and phone is not null), 'display name and phone required', '22023');
  update public.profiles set onboarding_completed_at = coalesce(onboarding_completed_at, now()) where id = (select auth.uid());
end; $$;

-- Persona workspaces resolved server-side from verified, active memberships.
create or replace function public.my_workspaces()
returns table (organization_id uuid, organization_name text, organization_kind text, role text, persona text, enabled boolean)
language sql stable security definer set search_path = '' as $$
  select o.id, o.name, o.kind, m.role,
    case
      when o.kind = 'platform' and m.role in ('owner','admin') then 'hq'
      when o.kind = 'platform' and m.role = 'dispatcher' then 'operations'
      when o.kind = 'platform' and m.role = 'finance' then 'finance'
      when m.role = 'courier' then 'courier'
      when o.kind in ('merchant','enterprise') then 'merchant'
      when o.kind = 'fleet' then 'fleet'
      when o.kind = 'territory_operator' then 'territory'
      else 'viewer' end,
    o.kind <> 'territory_operator'      -- territory operator commercial mode disabled (D-003)
  from public.organization_memberships m join public.organizations o on o.id = m.organization_id
  where m.user_id = (select auth.uid()) and m.status = 'active' and o.status = 'active' and app_private.current_user_active()
  union all
  select null, null, null, null, 'customer', app_private.current_user_active()
  where (select auth.uid()) is not null;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.create_invitation(uuid,text,text,int)', 'public.accept_invitation(text)', 'public.revoke_invitation(uuid)',
    'public.set_member_role(uuid,uuid,text)', 'public.set_member_status(uuid,uuid,text,text)', 'public.remove_member(uuid,uuid)',
    'public.set_account_status(uuid,text,text)', 'public.set_organization_verification(uuid,text,text)',
    'public.update_my_profile(text,text,jsonb)', 'public.complete_onboarding()', 'public.my_workspaces()']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- Membership audit attributes service-role writes to the asserted actor.
create or replace function app_private.audit_membership_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (coalesce(new.organization_id, old.organization_id), app_private.actor_id(), 'membership.' || lower(tg_op),
          'organization_membership', coalesce(new.user_id, old.user_id)::text,
          case when tg_op <> 'INSERT' then to_jsonb(old) end, case when tg_op <> 'DELETE' then to_jsonb(new) end);
  return coalesce(new, old);
end; $$;
