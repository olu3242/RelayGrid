-- B02: foundation hardening. Additive and backward compatible with 001_foundation.sql.
-- Clients get read-only, membership-scoped access. All writes go through service role or audited RPCs.

-- 1. Authorization helpers (security definer: evaluated without recursive RLS on memberships)
create schema if not exists app_private;
revoke all on schema app_private from public;
grant usage on schema app_private to authenticated, service_role;

create or replace function app_private.is_org_member(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.organization_memberships m
    where m.organization_id = p_org and m.user_id = (select auth.uid())
  );
$$;

create or replace function app_private.has_org_role(p_org uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.organization_memberships m
    where m.organization_id = p_org and m.user_id = (select auth.uid()) and m.role = any(p_roles)
  );
$$;

revoke all on function app_private.is_org_member(uuid), app_private.has_org_role(uuid, text[]) from public;
grant execute on function app_private.is_org_member(uuid), app_private.has_org_role(uuid, text[]) to authenticated, service_role;

-- 2. Replace 001 read policies with fully-qualified, helper-based equivalents
drop policy if exists organizations_member_read on public.organizations;
create policy organizations_member_read on public.organizations for select to authenticated
  using (app_private.is_org_member(organizations.id));

drop policy if exists membership_self_read on public.organization_memberships;
create policy membership_self_read on public.organization_memberships for select to authenticated
  using (user_id = (select auth.uid()));
create policy membership_admin_read on public.organization_memberships for select to authenticated
  using (app_private.has_org_role(organization_memberships.organization_id, array['owner','admin']));

drop policy if exists territories_member_read on public.territories;
create policy territories_member_read on public.territories for select to authenticated
  using (territories.operator_organization_id is not null
         and app_private.is_org_member(territories.operator_organization_id));

drop policy if exists orders_member_read on public.delivery_orders;
create policy orders_member_read on public.delivery_orders for select to authenticated
  using (app_private.is_org_member(delivery_orders.organization_id));

-- 3. FK / RLS lookup indexes
create index if not exists organization_memberships_user_idx on public.organization_memberships(user_id);
create index if not exists territories_operator_idx on public.territories(operator_organization_id);
create index if not exists delivery_orders_territory_idx on public.delivery_orders(territory_id);
create index if not exists delivery_orders_requested_by_idx on public.delivery_orders(requested_by);

-- 4. updated_at maintenance
create or replace function app_private.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end; $$;

drop trigger if exists delivery_orders_touch on public.delivery_orders;
create trigger delivery_orders_touch before update on public.delivery_orders
  for each row execute function app_private.touch_updated_at();

-- 5. Identity: profiles (1:1 with auth.users, self-service display name only)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text check (display_name is null or length(trim(display_name)) between 1 and 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
create policy profiles_self_read on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy profiles_self_update on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;

create trigger profiles_touch before update on public.profiles
  for each row execute function app_private.touch_updated_at();

create or replace function app_private.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end; $$;
revoke all on function app_private.handle_new_user() from public;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function app_private.handle_new_user();

insert into public.profiles (id) select u.id from auth.users u on conflict (id) do nothing;

-- 6. Append-only audit log (org-scoped; readable by owner/admin; no client writes)
create table if not exists public.audit_events (
  id bigint generated always as identity primary key,
  organization_id uuid,                    -- no FK: audit history must outlive org deletion
  actor_user_id uuid,                      -- null = service role / system
  action text not null,
  entity_type text not null,
  entity_id text,
  before_data jsonb,
  after_data jsonb,
  occurred_at timestamptz not null default now()
);
create index if not exists audit_events_org_time_idx on public.audit_events(organization_id, occurred_at desc);
alter table public.audit_events enable row level security;
create policy audit_events_admin_read on public.audit_events for select to authenticated
  using (audit_events.organization_id is not null
         and app_private.has_org_role(audit_events.organization_id, array['owner','admin']));
revoke all on public.audit_events from anon, authenticated;
grant select on public.audit_events to authenticated;

create or replace function app_private.audit_events_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin raise exception 'audit_events is append-only' using errcode = '42501'; end; $$;
create trigger audit_events_no_mutation before update or delete on public.audit_events
  for each row execute function app_private.audit_events_immutable();

create or replace function app_private.audit_membership_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, before_data, after_data)
  values (
    coalesce(new.organization_id, old.organization_id),
    (select auth.uid()),
    'membership.' || lower(tg_op),
    'organization_membership',
    coalesce(new.user_id, old.user_id)::text,
    case when tg_op <> 'INSERT' then to_jsonb(old) end,
    case when tg_op <> 'DELETE' then to_jsonb(new) end
  );
  return coalesce(new, old);
end; $$;
revoke all on function app_private.audit_membership_change() from public;

create trigger organization_memberships_audit after insert or update or delete on public.organization_memberships
  for each row execute function app_private.audit_membership_change();

-- 7. Invariant: an organization never loses its last owner (except via org deletion cascade)
create or replace function app_private.protect_last_owner()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.role = 'owner'
     and (tg_op = 'DELETE' or new.role <> 'owner' or new.organization_id <> old.organization_id)
     and exists (select 1 from public.organizations o where o.id = old.organization_id)
     and not exists (
       select 1 from public.organization_memberships m
       where m.organization_id = old.organization_id and m.role = 'owner' and m.user_id <> old.user_id)
  then
    raise exception 'organization % must retain at least one owner', old.organization_id using errcode = '23514';
  end if;
  return coalesce(new, old);
end; $$;

create trigger organization_memberships_last_owner before update or delete on public.organization_memberships
  for each row execute function app_private.protect_last_owner();
