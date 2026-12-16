-- B72: fleet vehicle registry, driver lifecycle, member directory and courier activation guard.
-- Closes WF05 "vehicles" (was NOT_IMPLEMENTED) and the persona gaps listed in TRACEABILITY-MATRIX (B71).

-- 1. Fleet vehicles. A vehicle belongs to a fleet organization; at most one active vehicle per driver.
create table public.fleet_vehicles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  label text not null check (length(trim(label)) between 2 and 60),
  vehicle_type text not null check (vehicle_type in ('bike','cargo_bike','car','suv','van')),
  capacity_parcels int not null check (capacity_parcels between 1 and 200),
  max_weight_grams int not null check (max_weight_grams between 1000 and 1500000),
  plate_last4 text check (plate_last4 ~ '^[A-Z0-9]{2,4}$'),           -- data minimization: never the full plate
  insurance_expires_on date,
  status text not null default 'active' check (status in ('active','maintenance','retired')),
  assigned_driver uuid references public.courier_profiles(user_id) on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (organization_id, label),
  check (assigned_driver is null or status = 'active')
);
create unique index fleet_vehicles_one_per_driver on public.fleet_vehicles(assigned_driver) where assigned_driver is not null;
create trigger fleet_vehicles_touch before update on public.fleet_vehicles for each row execute function app_private.touch_updated_at();
alter table public.fleet_vehicles enable row level security;
revoke all on public.fleet_vehicles from anon, authenticated;
grant select on public.fleet_vehicles to authenticated;
create policy fleet_vehicles_fleet_read on public.fleet_vehicles for select to authenticated
  using (app_private.has_org_role(organization_id, array['owner','admin','dispatcher']) or app_private.is_platform_staff());
create policy fleet_vehicles_driver_read on public.fleet_vehicles for select to authenticated
  using (assigned_driver = (select auth.uid()));

create or replace function app_private.assert_fleet_admin(p_org uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind = 'fleet'), 'not a fleet organization', '22023');
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']), 'fleet owner or admin only', '42501');
end; $$;
revoke all on function app_private.assert_fleet_admin(uuid) from public;

create or replace function public.upsert_fleet_vehicle(p_id uuid, p_org uuid, p_label text, p_type text, p_capacity int,
                                                       p_weight_grams int, p_plate_last4 text, p_insurance_expires date) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_org uuid;
begin
  if p_id is not null then
    select organization_id into v_org from public.fleet_vehicles where id = p_id for update;
    perform app_private.require(found, 'vehicle not found', 'P0002');
    perform app_private.require(v_org = p_org, 'vehicle belongs to another organization', '42501');
  end if;
  perform app_private.assert_fleet_admin(p_org);
  perform app_private.require(p_insurance_expires is null or p_insurance_expires >= current_date, 'insurance is already expired', '22023');
  if p_id is null then
    insert into public.fleet_vehicles (organization_id, label, vehicle_type, capacity_parcels, max_weight_grams, plate_last4, insurance_expires_on)
    values (p_org, trim(p_label), p_type, p_capacity, p_weight_grams, nullif(upper(trim(coalesce(p_plate_last4, ''))), ''), p_insurance_expires)
    returning id into v_id;
  else
    update public.fleet_vehicles set label = trim(p_label), vehicle_type = p_type, capacity_parcels = p_capacity, max_weight_grams = p_weight_grams,
           plate_last4 = nullif(upper(trim(coalesce(p_plate_last4, ''))), ''), insurance_expires_on = p_insurance_expires
     where id = p_id returning id into v_id;
    -- an assigned driver's declared capacity follows the vehicle
    update public.courier_profiles cp set vehicle_type = v.vehicle_type, capacity_parcels = v.capacity_parcels, max_weight_grams = v.max_weight_grams
      from public.fleet_vehicles v where v.id = v_id and cp.user_id = v.assigned_driver;
  end if;
  perform app_private.audit(p_org, case when p_id is null then 'fleet.vehicle.created' else 'fleet.vehicle.updated' end, 'fleet_vehicle', v_id::text, null,
    jsonb_build_object('label', trim(p_label), 'type', p_type, 'capacity', p_capacity));
  perform app_private.wf_signal('fleet', 'vehicle', p_org::text, p_org, null, 'fleet_vehicles:' || v_id, jsonb_build_object('vehicle', v_id));
  return v_id;
end; $$;

-- Assigning sets the driver's dispatch capacity from the vehicle; null unassigns. Drivers must belong to the same fleet.
create or replace function public.assign_fleet_vehicle(p_vehicle uuid, p_driver uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.fleet_vehicles;
begin
  select * into v from public.fleet_vehicles where id = p_vehicle for update;
  perform app_private.require(found, 'vehicle not found', 'P0002');
  perform app_private.assert_fleet_admin(v.organization_id);
  if p_driver is not null then
    perform app_private.require(v.status = 'active', 'vehicle is not active', '22023');
    perform app_private.require(v.insurance_expires_on is null or v.insurance_expires_on >= current_date, 'vehicle insurance expired', '22023');
    perform app_private.require(exists (select 1 from public.courier_profiles where user_id = p_driver and organization_id = v.organization_id),
      'driver is not in this fleet', '22023');
    update public.fleet_vehicles set assigned_driver = null where assigned_driver = p_driver and id <> p_vehicle;
    update public.courier_profiles set vehicle_type = v.vehicle_type, capacity_parcels = v.capacity_parcels, max_weight_grams = v.max_weight_grams
     where user_id = p_driver;
  end if;
  update public.fleet_vehicles set assigned_driver = p_driver where id = p_vehicle;
  perform app_private.audit(v.organization_id, 'fleet.vehicle.assigned', 'fleet_vehicle', p_vehicle::text,
    jsonb_build_object('driver', v.assigned_driver), jsonb_build_object('driver', p_driver));
end; $$;

create or replace function public.set_fleet_vehicle_status(p_vehicle uuid, p_status text, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.fleet_vehicles;
begin
  select * into v from public.fleet_vehicles where id = p_vehicle for update;
  perform app_private.require(found, 'vehicle not found', 'P0002');
  perform app_private.assert_fleet_admin(v.organization_id);
  perform app_private.require(p_status in ('active','maintenance','retired'), 'invalid vehicle status', '22023');
  perform app_private.require(v.status <> 'retired', 'retired vehicles cannot be reactivated; register a new vehicle', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  update public.fleet_vehicles set status = p_status, assigned_driver = case when p_status = 'active' then assigned_driver end where id = p_vehicle;
  perform app_private.audit(v.organization_id, 'fleet.vehicle.' || p_status, 'fleet_vehicle', p_vehicle::text,
    jsonb_build_object('status', v.status, 'driver', v.assigned_driver), jsonb_build_object('reason', trim(p_reason)));
end; $$;

-- 2. Driver directory for a fleet: identity, lifecycle, vehicle, 30-day work and earnings (route pay; tips excluded).
create or replace function public.fleet_drivers(p_org uuid) returns table (
  user_id uuid, display_name text, status text, document_status text, insurance_status text, eligibility_expires_on date,
  verification_source text, vehicle_label text, routes_30d int, completed_30d int, earnings_30d_cents bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher']) or app_private.is_platform_staff(), 'not permitted', '42501');
  return query
  select cp.user_id, coalesce(nullif(p.display_name, ''), 'driver ' || right(cp.user_id::text, 6)), cp.status, cp.document_status, cp.insurance_status,
         cp.eligibility_expires_on, cp.verification_source,
         (select fv.label from public.fleet_vehicles fv where fv.assigned_driver = cp.user_id),
         (select count(*)::int from public.routes r where r.courier_user_id = cp.user_id and r.planned_start > now() - interval '30 days'),
         (select count(*)::int from public.routes r where r.courier_user_id = cp.user_id and r.status = 'completed' and r.planned_start > now() - interval '30 days'),
         (select coalesce(sum(r.courier_pay_cents), 0)::bigint from public.routes r
           where r.courier_user_id = cp.user_id and r.status = 'completed' and r.planned_start > now() - interval '30 days')
    from public.courier_profiles cp left join public.profiles p on p.id = cp.user_id
   where cp.organization_id = p_org order by 2;
end; $$;

-- 3. Member directory (profiles are self-read under RLS; owners/admins need names and emails to manage roles).
create or replace function public.org_members(p_org uuid) returns table (user_id uuid, display_name text, email text, role text, status text, joined_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin'])
    or (app_private.is_platform_role(array['owner','admin']) and p_org = app_private.platform_org_id()), 'owner or admin only', '42501');
  return query
  select m.user_id, coalesce(nullif(p.display_name, ''), split_part(u.email, '@', 1)), u.email::text, m.role, m.status, m.created_at
    from public.organization_memberships m join auth.users u on u.id = m.user_id left join public.profiles p on p.id = m.user_id
   where m.organization_id = p_org order by m.role = 'owner' desc, 2;
end; $$;

-- 4. Activation guard: a courier becomes active only with verified documents and insurance that have not expired,
-- and only by platform operations. Fleet owners/admins manage their drivers' lifecycle (inactive, suspended) but cannot activate.
create or replace function public.set_courier_status(p_user uuid, p_status text, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.courier_profiles; v_platform boolean := app_private.is_platform_role(array['owner','admin','dispatcher']);
begin
  select * into v from public.courier_profiles where user_id = p_user for update;
  perform app_private.require(found, 'courier profile not found', 'P0002');
  perform app_private.require(v_platform or app_private.has_org_role(v.organization_id, array['owner','admin']), 'not permitted');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  if p_status = 'active' then
    perform app_private.require(v_platform, 'only platform operations can activate a courier', '42501');
    perform app_private.require(v.document_status = 'verified' and v.insurance_status = 'verified'
      and (v.eligibility_expires_on is null or v.eligibility_expires_on >= current_date),
      'activation requires verified documents and insurance that have not expired', '22023');
  end if;
  update public.courier_profiles set status = p_status where user_id = p_user;
  perform app_private.audit(v.organization_id, 'courier.status.' || p_status, 'courier_profile', p_user::text,
    jsonb_build_object('status', v.status), jsonb_build_object('reason', p_reason));
end; $$;

-- HQ onboarding queue: couriers not yet active (or not verified), with the name and organization operations need to act.
create or replace function public.courier_onboarding_queue() returns table (user_id uuid, display_name text, organization_name text, status text,
  document_status text, insurance_status text, eligibility_expires_on date, verification_source text, screening_status text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform operations only', '42501');
  return query
  select cp.user_id, coalesce(nullif(p.display_name, ''), 'courier ' || right(cp.user_id::text, 6)), o.name, cp.status, cp.document_status, cp.insurance_status,
         cp.eligibility_expires_on, cp.verification_source,
         (select sc.status from public.screening_checks sc where sc.courier_user_id = cp.user_id order by sc.consented_at desc limit 1), cp.created_at
    from public.courier_profiles cp join public.organizations o on o.id = cp.organization_id left join public.profiles p on p.id = cp.user_id
   where cp.status <> 'active' or cp.document_status <> 'verified' or cp.insurance_status <> 'verified'
      or (cp.eligibility_expires_on is not null and cp.eligibility_expires_on < current_date + 30)
   order by cp.created_at;
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.upsert_fleet_vehicle(uuid,uuid,text,text,int,int,text,date)', 'public.assign_fleet_vehicle(uuid,uuid)',
    'public.set_fleet_vehicle_status(uuid,text,text)', 'public.fleet_drivers(uuid)', 'public.org_members(uuid)', 'public.set_courier_status(uuid,text,text)', 'public.courier_onboarding_queue()']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

-- 5. WF05: the vehicle registry is now observable.
update public.workflow_steps set source = 'fleet', match_value = 'vehicle', automation = 'ASSISTED',
       note = 'fleet admin registers vehicles; assignment sets the driver''s dispatch capacity'
 where definition_code = 'WF05' and step_key = 'vehicles';
