-- B07: courier & fleet capacity. Eligibility requires verified documents and insurance; synthetic
-- (simulated) verification is only accepted where the platform setting explicitly allows it (local dev).
create extension if not exists btree_gist with schema extensions;

create table public.courier_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  organization_id uuid not null references public.organizations(id),   -- platform (independent) or fleet partner
  status text not null default 'onboarding' check (status in ('onboarding','active','inactive','suspended')),
  is_founder boolean not null default false,
  vehicle_type text not null default 'car' check (vehicle_type in ('bike','cargo_bike','car','suv','van')),
  capacity_parcels int not null default 8 check (capacity_parcels between 1 and 200),
  max_weight_grams int not null default 90000 check (max_weight_grams between 1000 and 1500000),
  service_radius_miles numeric(5,1) not null default 10 check (service_radius_miles between 1 and 60),
  home_lat numeric(9,6), home_lng numeric(9,6),
  vehicle_cost_cents_per_mile int check (vehicle_cost_cents_per_mile between 0 and 200),
  preferences jsonb not null default '{}',
  document_status text not null default 'unverified' check (document_status in ('unverified','pending','verified','expired','rejected')),
  insurance_status text not null default 'unverified' check (insurance_status in ('unverified','pending','verified','expired','rejected')),
  verification_source text not null default 'none' check (verification_source in ('none','synthetic','manual','provider')),
  eligibility_expires_on date,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index courier_profiles_org_idx on public.courier_profiles(organization_id);
create trigger courier_profiles_touch before update on public.courier_profiles for each row execute function app_private.touch_updated_at();
alter table public.courier_profiles enable row level security;
revoke all on public.courier_profiles from anon, authenticated;
grant select on public.courier_profiles to authenticated;
create policy courier_profiles_self_read on public.courier_profiles for select to authenticated using (user_id = (select auth.uid()));
create policy courier_profiles_fleet_read on public.courier_profiles for select to authenticated
  using (app_private.has_org_role(courier_profiles.organization_id, array['owner','admin','dispatcher']));
create policy courier_profiles_ops_read on public.courier_profiles for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

create table public.courier_availability (
  id uuid primary key default gen_random_uuid(),
  courier_user_id uuid not null references public.courier_profiles(user_id) on delete cascade,
  during tstzrange not null check (not isempty(during) and upper(during) - lower(during) <= interval '14 hours'),
  exclude using gist (courier_user_id with =, during with &&)
);
alter table public.courier_availability enable row level security;
revoke all on public.courier_availability from anon, authenticated;
grant select on public.courier_availability to authenticated;
create policy courier_availability_read on public.courier_availability for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher'])
         or exists (select 1 from public.courier_profiles p where p.user_id = courier_availability.courier_user_id
                    and app_private.has_org_role(p.organization_id, array['owner','admin','dispatcher'])));

-- Concurrent-assignment protection: a courier can never hold overlapping reservations.
create table public.capacity_reservations (
  id uuid primary key default gen_random_uuid(),
  courier_user_id uuid not null references public.courier_profiles(user_id) on delete cascade,
  route_id uuid not null,
  during tstzrange not null check (not isempty(during)),
  created_at timestamptz not null default now(),
  unique (route_id),
  exclude using gist (courier_user_id with =, during with &&)
);
alter table public.capacity_reservations enable row level security;
revoke all on public.capacity_reservations from anon, authenticated;
grant select on public.capacity_reservations to authenticated;
create policy capacity_reservations_read on public.capacity_reservations for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

create or replace function app_private.courier_ineligibility(p_user uuid, p_at timestamptz default now()) returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce((select array_remove(array[
      case when p.status <> 'active' then 'courier status ' || p.status end,
      case when pr.account_status <> 'active' then 'account suspended' end,
      case when p.document_status <> 'verified' then 'documents ' || p.document_status end,
      case when p.insurance_status <> 'verified' then 'insurance ' || p.insurance_status end,
      case when p.eligibility_expires_on is null or p.eligibility_expires_on < (p_at at time zone 'America/Chicago')::date then 'eligibility expired' end,
      case when p.verification_source = 'synthetic' and not coalesce((app_private.setting('allow_synthetic_verification'))::boolean, false)
           then 'synthetic verification not accepted in this environment' end,
      case when not exists (select 1 from public.organizations o where o.id = p.organization_id and o.status = 'active') then 'organization inactive' end
    ], null)
    from public.courier_profiles p join public.profiles pr on pr.id = p.user_id where p.user_id = p_user),
    array['no courier profile'])
$$;
create or replace function app_private.courier_eligible(p_user uuid, p_at timestamptz default now()) returns boolean
language sql stable security definer set search_path = '' as $$ select cardinality(app_private.courier_ineligibility(p_user, p_at)) = 0 $$;
revoke all on function app_private.courier_ineligibility(uuid, timestamptz), app_private.courier_eligible(uuid, timestamptz) from public;
grant execute on function app_private.courier_ineligibility(uuid, timestamptz), app_private.courier_eligible(uuid, timestamptz) to authenticated, service_role;

create or replace function public.my_courier_eligibility() returns text[]
language sql stable security definer set search_path = '' as $$ select app_private.courier_ineligibility((select auth.uid())) $$;

-- Courier self-service (cannot touch verification or status).
create or replace function public.upsert_my_courier_profile(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_org uuid;
begin
  perform app_private.require(v_uid is not null and app_private.current_user_active(), 'active account required');
  select m.organization_id into v_org from public.organization_memberships m join public.organizations o on o.id = m.organization_id
   where m.user_id = v_uid and m.role = 'courier' and m.status = 'active' and o.kind in ('platform','fleet') order by o.kind limit 1;
  perform app_private.require(v_org is not null, 'courier membership required (platform or fleet partner)');
  insert into public.courier_profiles (user_id, organization_id, vehicle_type, capacity_parcels, max_weight_grams, service_radius_miles,
    home_lat, home_lng, vehicle_cost_cents_per_mile, preferences)
  values (v_uid, v_org, coalesce(p->>'vehicle_type','car'), coalesce((p->>'capacity_parcels')::int, 8), coalesce((p->>'max_weight_grams')::int, 90000),
    coalesce((p->>'service_radius_miles')::numeric, 10), (p->>'home_lat')::numeric, (p->>'home_lng')::numeric,
    (p->>'vehicle_cost_cents_per_mile')::int, coalesce(p->'preferences', '{}'))
  on conflict (user_id) do update set vehicle_type = excluded.vehicle_type, capacity_parcels = excluded.capacity_parcels,
    max_weight_grams = excluded.max_weight_grams, service_radius_miles = excluded.service_radius_miles, home_lat = excluded.home_lat,
    home_lng = excluded.home_lng, vehicle_cost_cents_per_mile = excluded.vehicle_cost_cents_per_mile, preferences = excluded.preferences;
end; $$;

create or replace function public.set_my_availability(p_start timestamptz, p_end timestamptz) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(exists (select 1 from public.courier_profiles where user_id = (select auth.uid())), 'courier profile required');
  perform app_private.require(p_end > p_start and p_end > now(), 'invalid availability window', '22023');
  insert into public.courier_availability (courier_user_id, during) values ((select auth.uid()), tstzrange(p_start, p_end)) returning id into v_id;
  return v_id;
exception when exclusion_violation then
  raise exception 'availability overlaps an existing window' using errcode = '23P01';
end; $$;

create or replace function public.clear_my_availability(p_id uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.courier_availability where id = p_id and courier_user_id = (select auth.uid()) and lower(during) > now();
$$;

-- Verification is recorded by platform ops (or a provider adapter on the service path) and always audited.
create or replace function public.set_courier_verification(p_user uuid, p_document text, p_insurance text, p_expires date, p_source text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_before jsonb;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin']), 'platform admins only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_source in ('synthetic','manual','provider'), 'invalid verification source', '22023');
  select jsonb_build_object('document', document_status, 'insurance', insurance_status, 'source', verification_source) into v_before
    from public.courier_profiles where user_id = p_user for update;
  perform app_private.require(v_before is not null, 'courier profile not found', 'P0002');
  update public.courier_profiles set document_status = p_document, insurance_status = p_insurance, eligibility_expires_on = p_expires,
    verification_source = p_source where user_id = p_user;
  perform app_private.audit(app_private.platform_org_id(), 'courier.verification', 'courier_profile', p_user::text, v_before,
    jsonb_build_object('document', p_document, 'insurance', p_insurance, 'expires', p_expires, 'source', p_source));
end; $$;

create or replace function public.set_courier_status(p_user uuid, p_status text, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select organization_id into v_org from public.courier_profiles where user_id = p_user for update;
  perform app_private.require(v_org is not null, 'courier profile not found', 'P0002');
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher'])
    or app_private.has_org_role(v_org, array['owner','admin']), 'not permitted');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  update public.courier_profiles set status = p_status where user_id = p_user;
  perform app_private.audit(v_org, 'courier.status.' || p_status, 'courier_profile', p_user::text, null, jsonb_build_object('reason', p_reason));
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.my_courier_eligibility()', 'public.upsert_my_courier_profile(jsonb)',
    'public.set_my_availability(timestamptz,timestamptz)', 'public.clear_my_availability(uuid)',
    'public.set_courier_verification(uuid,text,text,date,text)', 'public.set_courier_status(uuid,text,text)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
