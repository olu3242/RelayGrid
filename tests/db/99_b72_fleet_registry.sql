-- B72: fleet vehicle registry, driver lifecycle, member directory, courier activation guard.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

-- prerequisite: a fleet driver (e2) declares a profile; it binds to the fleet partner
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4120,"home_lng":-98.4940}');

-- vehicle registry: fleet owner only; merchants, drivers and other orgs cannot register
select t.throws($$select public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000f', 'Van 1', 'van', 40, 400000, 'K7Q', '2027-06-30')$$,
                'fleet owner or admin only', 'B72: a driver cannot register fleet vehicles');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000a', 'Van 1', 'van', 40, 400000, null, null)$$,
                'not a fleet organization', 'B72: a merchant organization cannot hold fleet vehicles');
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.throws($$select public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000f', 'Old van', 'van', 40, 400000, null, current_date - 1)$$,
                'insurance is already expired', 'B72: a vehicle with expired insurance cannot be registered');
insert into ids select 'v1', public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000f', 'Van 1', 'van', 40, 400000, 'k7q', '2027-06-30');
select t.throws($$select public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000f', 'Van 1', 'van', 40, 400000, null, null)$$,
                '23505', 'B72: vehicle labels are unique within a fleet');
select t.ok((select plate_last4 = 'K7Q' from public.fleet_vehicles where id = t.id('v1')), 'B72: only the plate suffix is stored, normalized');

-- assignment sets the driver's dispatch capacity from the vehicle
select public.assign_fleet_vehicle(t.id('v1'), '00000000-0000-0000-0000-0000000000e2');
select t.ok((select vehicle_type = 'van' and capacity_parcels = 40 and max_weight_grams = 400000 from public.courier_profiles
              where user_id = '00000000-0000-0000-0000-0000000000e2'), 'B72: assignment sets the driver''s vehicle capacity');
select t.throws($$select public.assign_fleet_vehicle(t.id('v1'), '00000000-0000-0000-0000-0000000000e1')$$,
                'driver is not in this fleet', 'B72: an independent courier cannot be assigned a fleet vehicle');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) = 1 from public.fleet_vehicles), 'B72: the assigned driver sees their vehicle');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) = 0 from public.fleet_vehicles), 'B72: other couriers do not see fleet vehicles');

-- a second vehicle takes over the driver; the first is released (one vehicle per driver)
select t.as_user('00000000-0000-0000-0000-0000000000dd');
insert into ids select 'v2', public.upsert_fleet_vehicle(null, '10000000-0000-0000-0000-00000000000f', 'Car 2', 'car', 10, 90000, null, null);
select public.assign_fleet_vehicle(t.id('v2'), '00000000-0000-0000-0000-0000000000e2');
select t.ok((select assigned_driver is null from public.fleet_vehicles where id = t.id('v1')), 'B72: reassigning a driver releases the previous vehicle');
select t.ok((select capacity_parcels = 10 from public.courier_profiles where user_id = '00000000-0000-0000-0000-0000000000e2'), 'B72: capacity follows the new vehicle');

-- maintenance releases the driver; retired vehicles stay retired
select public.set_fleet_vehicle_status(t.id('v2'), 'maintenance', 'brake service');
select t.ok((select status = 'maintenance' and assigned_driver is null from public.fleet_vehicles where id = t.id('v2')), 'B72: maintenance releases the driver');
select t.throws($$select public.assign_fleet_vehicle(t.id('v2'), '00000000-0000-0000-0000-0000000000e2')$$, 'vehicle is not active', 'B72: a vehicle in maintenance cannot be assigned');
select public.set_fleet_vehicle_status(t.id('v1'), 'retired', 'sold');
select t.throws($$select public.set_fleet_vehicle_status(t.id('v1'), 'active', 'bought back')$$, 'retired vehicles cannot be reactivated', 'B72: retirement is final');
select t.ok((select count(*) >= 4 from public.audit_events where action like 'fleet.vehicle.%'), 'B72: vehicle changes are audited');

-- WF05 vehicles step is observable now
reset role;
select t.ok((select count(*) >= 1 from public.workflow_step_runs sr join public.workflow_instances wi on wi.id = sr.instance_id
              where wi.definition_code = 'WF05' and sr.step_key = 'vehicles') or
            (select automation = 'ASSISTED' and source = 'fleet' from public.workflow_steps where definition_code = 'WF05' and step_key = 'vehicles'),
            'B72: WF05 vehicles step is defined and observable');

-- driver directory: fleet staff see names, lifecycle and 30-day earnings; drivers and other orgs do not
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.ok((select count(*) = 1 and bool_and(earnings_30d_cents = 0) from public.fleet_drivers('10000000-0000-0000-0000-00000000000f')), 'B72: fleet driver directory lists the fleet''s drivers');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select * from public.fleet_drivers('10000000-0000-0000-0000-00000000000f')$$, 'not permitted', 'B72: other organizations cannot list fleet drivers');

-- activation guard: fleet admins cannot activate; platform ops cannot activate an unverified courier
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.throws($$select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'ready to go')$$,
                'only platform operations can activate', 'B72: a fleet owner cannot activate a driver');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'inactive', 'left the fleet');
select t.ok((select status = 'inactive' from public.courier_profiles where user_id = '00000000-0000-0000-0000-0000000000e2'), 'B72: a fleet owner can offboard a driver');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'ready to go')$$,
                'activation requires verified documents', 'B72: an unverified courier cannot be activated');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2', 'verified', 'verified', current_date - 1, 'synthetic');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'ready to go')$$,
                'activation requires verified documents', 'B72: an expired verification cannot activate');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2', 'verified', 'verified', current_date + 365, 'synthetic');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'onboarding complete');
select t.ok((select status = 'active' from public.courier_profiles where user_id = '00000000-0000-0000-0000-0000000000e2'), 'B72: platform ops activate a verified courier');

-- member directory: owners/admins only; includes email for role management
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) >= 2 and bool_and(email like '%@%') from public.org_members('10000000-0000-0000-0000-00000000000a')), 'B72: owner sees the member directory');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select * from public.org_members('10000000-0000-0000-0000-00000000000a')$$, 'owner or admin only', 'B72: a dispatcher cannot list members');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select * from public.org_members('10000000-0000-0000-0000-00000000000a')$$, 'owner or admin only', 'B72: HQ cannot list a merchant''s members');
select t.ok((select count(*) >= 3 from public.org_members((select id from public.organizations where kind = 'platform' order by created_at limit 1))), 'B72: HQ lists platform staff (intervention assignment)');
reset role;

-- HQ onboarding queue: platform operations only
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'suspended', 'insurance lapse reported');
select t.ok((select count(*) = 1 from public.courier_onboarding_queue() where user_id = '00000000-0000-0000-0000-0000000000e2' and status = 'suspended'), 'B72: operations see suspended couriers awaiting review');
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.throws($$select * from public.courier_onboarding_queue()$$, 'platform operations only', 'B72: fleets cannot read the platform onboarding queue');
reset role;
