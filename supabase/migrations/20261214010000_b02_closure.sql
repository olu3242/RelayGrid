-- B02 closure: concurrency-safe ownership, immutable membership keys, scoped HQ access,
-- customer service-availability surface, and explicit grant hygiene against Supabase default privileges.

-- 0. Grant hygiene: Supabase grants ALL on new public objects to anon/authenticated by default.
revoke all on public.organizations, public.organization_memberships, public.territories, public.delivery_orders
  from anon, authenticated;
grant select on public.organizations, public.organization_memberships, public.territories, public.delivery_orders
  to authenticated;
revoke all on sequence public.audit_events_id_seq from anon, authenticated;

alter table public.organizations add column if not exists updated_at timestamptz not null default now();

-- 1. Concurrency-safe "at least one owner" invariant.
-- Writing the organization row serializes concurrent ownership changes per org: under READ COMMITTED the
-- second writer waits and then re-checks against committed state; under REPEATABLE READ/SERIALIZABLE it
-- fails with 40001. Skipped when the org row is gone (org deletion cascade).
drop trigger if exists organization_memberships_last_owner on public.organization_memberships;
drop function if exists app_private.protect_last_owner();

create or replace function app_private.enforce_owner_present()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_rows int;
begin
  update public.organizations set updated_at = now() where id = old.organization_id;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return null; end if;
  if not exists (select 1 from public.organization_memberships m
                 where m.organization_id = old.organization_id and m.role = 'owner') then
    raise exception 'organization % must retain at least one owner', old.organization_id using errcode = '23514';
  end if;
  return null;
end; $$;
revoke all on function app_private.enforce_owner_present() from public;

-- Deferrable so a transaction may promote-then-demote in either order with SET CONSTRAINTS ... DEFERRED.
create constraint trigger organization_memberships_owner_present
  after update or delete on public.organization_memberships
  deferrable initially immediate
  for each row when (old.role = 'owner')
  execute function app_private.enforce_owner_present();

-- 2. Membership keys are immutable: moving a member between orgs is delete + insert (two scoped audit events).
create or replace function app_private.membership_keys_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.organization_id is distinct from old.organization_id or new.user_id is distinct from old.user_id then
    raise exception 'membership organization/user cannot be reassigned; remove and re-invite instead'
      using errcode = '23514';
  end if;
  return new;
end; $$;
revoke all on function app_private.membership_keys_immutable() from public;
create trigger organization_memberships_keys_immutable before update on public.organization_memberships
  for each row execute function app_private.membership_keys_immutable();

-- 3. Platform HQ: directory-level read + time-boxed, reasoned, audited tenant access grants (read-only).
create or replace function app_private.is_platform_staff()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.organization_memberships m
    join public.organizations o on o.id = m.organization_id
    where o.kind = 'platform' and m.user_id = (select auth.uid()) and m.role in ('owner','admin')
  );
$$;

create table public.hq_access_grants (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  granted_to uuid not null references auth.users(id) on delete cascade,
  reason text not null check (length(trim(reason)) >= 10),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > created_at and expires_at <= created_at + interval '8 hours')
);
create index hq_access_grants_lookup_idx on public.hq_access_grants(granted_to, organization_id, expires_at);
alter table public.hq_access_grants enable row level security;
revoke all on public.hq_access_grants from anon, authenticated;
grant select on public.hq_access_grants to authenticated;
create policy hq_access_grants_read on public.hq_access_grants for select to authenticated
  using (granted_to = (select auth.uid()) or app_private.is_platform_staff());

create or replace function app_private.has_hq_access(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.is_platform_staff() and exists (
    select 1 from public.hq_access_grants g
    where g.organization_id = p_org and g.granted_to = (select auth.uid())
      and g.revoked_at is null and now() < g.expires_at
  );
$$;

revoke all on function app_private.is_platform_staff(), app_private.has_hq_access(uuid) from public;
grant execute on function app_private.is_platform_staff(), app_private.has_hq_access(uuid) to authenticated, service_role;

create or replace function public.request_hq_access(p_organization_id uuid, p_reason text, p_minutes int default 60)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_uid uuid := (select auth.uid());
begin
  if v_uid is null or not app_private.is_platform_staff() then
    raise exception 'platform staff only' using errcode = '42501';
  end if;
  if p_minutes is null or p_minutes < 5 or p_minutes > 480 then
    raise exception 'access window must be 5..480 minutes' using errcode = '22023';
  end if;
  insert into public.hq_access_grants (organization_id, granted_to, reason, expires_at)
  values (p_organization_id, v_uid, trim(p_reason), now() + make_interval(mins => p_minutes))
  returning id into v_id;
  insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, after_data)
  values (p_organization_id, v_uid, 'hq_access.granted', 'hq_access_grant', v_id::text,
          jsonb_build_object('reason', trim(p_reason), 'minutes', p_minutes));
  return v_id;
end; $$;

create or replace function public.revoke_hq_access(p_grant_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_grant public.hq_access_grants; v_uid uuid := (select auth.uid());
begin
  select * into v_grant from public.hq_access_grants where id = p_grant_id for update;
  if not found or not (v_grant.granted_to = v_uid or app_private.is_platform_staff()) then
    raise exception 'grant not found' using errcode = '42501';
  end if;
  if v_grant.revoked_at is null then
    update public.hq_access_grants set revoked_at = now() where id = p_grant_id;
    insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id)
    values (v_grant.organization_id, v_uid, 'hq_access.revoked', 'hq_access_grant', p_grant_id::text);
  end if;
end; $$;

revoke all on function public.request_hq_access(uuid, text, int), public.revoke_hq_access(uuid) from public, anon;
grant execute on function public.request_hq_access(uuid, text, int), public.revoke_hq_access(uuid) to authenticated;

create policy organizations_platform_read on public.organizations for select to authenticated
  using (app_private.is_platform_staff());
create policy territories_platform_read on public.territories for select to authenticated
  using (app_private.is_platform_staff());
create policy membership_hq_read on public.organization_memberships for select to authenticated
  using (app_private.has_hq_access(organization_memberships.organization_id));
create policy orders_hq_read on public.delivery_orders for select to authenticated
  using (app_private.has_hq_access(delivery_orders.organization_id));
create policy audit_events_hq_read on public.audit_events for select to authenticated
  using (audit_events.organization_id is not null and app_private.has_hq_access(audit_events.organization_id));

-- 4. Customer-facing coverage: availability only, never operator/tenant data.
create table public.territory_service_areas (
  territory_id uuid not null references public.territories(id) on delete cascade,
  postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  primary key (territory_id, postal_code)
);
create index territory_service_areas_postal_idx on public.territory_service_areas(postal_code);
alter table public.territory_service_areas enable row level security;
revoke all on public.territory_service_areas from anon, authenticated;
grant select on public.territory_service_areas to authenticated;
create policy territory_service_areas_platform_read on public.territory_service_areas for select to authenticated
  using (app_private.is_platform_staff());

create or replace function public.check_service_availability(p_postal_code text)
returns table (serviceable boolean, territory_name text, city text, state_code text, service_status text)
language sql stable security definer set search_path = '' as $$
  select true, t.name, t.city, t.state_code, t.status
  from public.territory_service_areas a join public.territories t on t.id = a.territory_id
  where a.postal_code = trim(p_postal_code) and t.status in ('pilot','active')
  union all
  select false, null, null, null, null
  where not exists (
    select 1 from public.territory_service_areas a join public.territories t on t.id = a.territory_id
    where a.postal_code = trim(p_postal_code) and t.status in ('pilot','active'));
$$;

create or replace function public.list_service_coverage()
returns table (territory_name text, city text, state_code text, service_status text, postal_codes text[])
language sql stable security definer set search_path = '' as $$
  select t.name, t.city, t.state_code, t.status, array_agg(a.postal_code order by a.postal_code)
  from public.territories t join public.territory_service_areas a on a.territory_id = t.id
  where t.status in ('pilot','active')
  group by t.id, t.name, t.city, t.state_code, t.status;
$$;

revoke all on function public.check_service_availability(text), public.list_service_coverage() from public;
grant execute on function public.check_service_availability(text), public.list_service_coverage() to anon, authenticated;
