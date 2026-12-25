-- LOCAL DEMO SEED — SYNTHETIC DATA ONLY. Never apply to a hosted project (NO-GO hosted modifications).
-- Enables synthetic courier verification and disables MFA enforcement for local development only.
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
-- B77: the local demo keeps the operating-day close manual (the E2E exercises the operator path); the worker scheduler is
-- verified by tests that enable it explicitly. Hosted default: enabled.
update app_private.settings set value = jsonb_set(value, '{enabled}', 'false') where key = 'day_close_schedule';
insert into auth.users values
 ('00000000-0000-0000-0000-0000000000f1','hq@relaygrid.test'), ('00000000-0000-0000-0000-0000000000f2','ops@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000f3','finance@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000a1','owner@alamo-florist.test'), ('00000000-0000-0000-0000-0000000000a2','dispatch@alamo-florist.test'),
 ('00000000-0000-0000-0000-0000000000b1','owner@pearl-bakery.test'), ('00000000-0000-0000-0000-0000000000c1','customer@example.test'),
 ('00000000-0000-0000-0000-0000000000e1','eve@couriers.test'), ('00000000-0000-0000-0000-0000000000e2','ezra@couriers.test'),
 ('00000000-0000-0000-0000-0000000000dd','owner@mission-fleet.test'),
 ('00000000-0000-0000-0000-0000000000d0','operator@territory-partner.test');
insert into public.organizations (id,name,kind,verification_status) values
 ('10000000-0000-0000-0000-0000000000f0','RelayGrid HQ','platform','verified'),
 ('10000000-0000-0000-0000-00000000000a','Alamo Florist','merchant','verified'),
 ('10000000-0000-0000-0000-00000000000b','Pearl Bakery','merchant','verified'),
 ('10000000-0000-0000-0000-00000000000f','Mission Fleet','fleet','verified'),
 ('10000000-0000-0000-0000-0000000000d0','Hill Country Territory Partner (synthetic, disabled mode)','territory_operator','pending');
insert into public.organization_memberships (organization_id,user_id,role) values
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f1','owner'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f2','dispatcher'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f3','finance'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000e1','courier'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','owner'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','dispatcher'),
 ('10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-0000000000b1','owner'),
 ('10000000-0000-0000-0000-00000000000f','00000000-0000-0000-0000-0000000000dd','owner'),
 ('10000000-0000-0000-0000-00000000000f','00000000-0000-0000-0000-0000000000e2','courier'),
 ('10000000-0000-0000-0000-0000000000d0','00000000-0000-0000-0000-0000000000d0','owner');
insert into public.territories (id,name,operator_organization_id,status) values
 ('20000000-0000-0000-0000-000000000001','San Antonio Central','10000000-0000-0000-0000-0000000000f0','pilot');
insert into public.territory_service_areas
 select '20000000-0000-0000-0000-000000000001', z from unnest(array['78201','78202','78203','78204','78205','78207','78208','78209','78210','78212','78215','78216']) z;
update public.profiles p set display_name = split_part(u.email, '@', 1) from auth.users u where u.id = p.id and p.display_name is null;
-- couriers: synthetic screening (labelled 'synthetic'; never counts as verified on hosted)
insert into public.courier_profiles (user_id, organization_id, status, vehicle_type, capacity_parcels, max_weight_grams, service_radius_miles, home_lat, home_lng,
  document_status, insurance_status, verification_source, eligibility_expires_on)
values ('00000000-0000-0000-0000-0000000000e1','10000000-0000-0000-0000-0000000000f0','active','car',12,40000,12,29.4241,-98.4936,'verified','verified','synthetic',(now() + interval '1 year')::date),
       ('00000000-0000-0000-0000-0000000000e2','10000000-0000-0000-0000-00000000000f','active','suv',20,60000,15,29.4300,-98.4900,'verified','verified','synthetic',(now() + interval '1 year')::date);
-- G05: the founder can drive routes. No availability is seeded, so the founder is never offered work until they
-- set a window in the courier workspace. Founder driving pay is courier pay (account 2000), separate from owner profit.
insert into public.courier_profiles (user_id, organization_id, status, vehicle_type, capacity_parcels, max_weight_grams, service_radius_miles, home_lat, home_lng,
  document_status, insurance_status, verification_source, eligibility_expires_on, is_founder)
values ('00000000-0000-0000-0000-0000000000f1','10000000-0000-0000-0000-0000000000f0','active','car',10,40000,12,29.4241,-98.4936,'verified','verified','synthetic',(now() + interval '1 year')::date, true);
insert into public.courier_availability (courier_user_id, during)
select u, tstzrange(now() - interval '1 hour', now() + interval '13 hours')  -- relative to seed time; couriers update it in-app
  from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
insert into public.fixed_costs (label, category, monthly_cents) values
 ('Commercial auto + cargo insurance (estimate)', 'insurance', 45000), ('Software & hosting (free tiers)', 'software', 0),
 ('Phone & data', 'phone', 6000), ('Bookkeeping', 'accounting', 5000);
