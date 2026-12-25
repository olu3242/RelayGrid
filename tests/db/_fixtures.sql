-- Shared synthetic fixtures (San Antonio pilot). Users: f1 HQ owner, f2 ops dispatcher, f3 finance,
-- a1 merchant owner, a2 merchant dispatcher, b1 other merchant owner, c1 customer, e1/e2 couriers, g1 fleet owner.
insert into auth.users values
 ('00000000-0000-0000-0000-0000000000f1','hq@relaygrid.test'), ('00000000-0000-0000-0000-0000000000f2','ops@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000f3','finance@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000a1','owner@alamo-florist.test'), ('00000000-0000-0000-0000-0000000000a2','dispatch@alamo-florist.test'),
 ('00000000-0000-0000-0000-0000000000b1','owner@pearl-bakery.test'), ('00000000-0000-0000-0000-0000000000c1','customer@example.test'),
 ('00000000-0000-0000-0000-0000000000e1','eve@couriers.test'), ('00000000-0000-0000-0000-0000000000e2','ezra@couriers.test'),
 ('00000000-0000-0000-0000-0000000000dd','owner@mission-fleet.test');
insert into public.organizations (id,name,kind,verification_status) values
 ('10000000-0000-0000-0000-0000000000f0','RelayGrid HQ','platform','verified'),
 ('10000000-0000-0000-0000-00000000000a','Alamo Florist','merchant','verified'),
 ('10000000-0000-0000-0000-00000000000b','Pearl Bakery','merchant','verified'),
 ('10000000-0000-0000-0000-00000000000f','Mission Fleet','fleet','verified');
insert into public.organization_memberships (organization_id,user_id,role) values
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f1','owner'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f2','dispatcher'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f3','finance'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000e1','courier'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','owner'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','dispatcher'),
 ('10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-0000000000b1','owner'),
 ('10000000-0000-0000-0000-00000000000f','00000000-0000-0000-0000-0000000000dd','owner'),
 ('10000000-0000-0000-0000-00000000000f','00000000-0000-0000-0000-0000000000e2','courier');
insert into public.territories (id,name,operator_organization_id,status) values
 ('20000000-0000-0000-0000-000000000001','San Antonio Central','10000000-0000-0000-0000-0000000000f0','pilot');
insert into public.territory_service_areas
 select '20000000-0000-0000-0000-000000000001', z from unnest(array['78201','78202','78203','78204','78205','78207','78208','78209','78210','78212','78215','78216']) z;
-- Canonical order payload (Alamo Florist, Southtown -> Alamo Heights, ~5 mi).
create function t.order_payload(ref text default null) returns jsonb language sql as $$
  select jsonb_build_object('pickup_address','1100 S Alamo St, San Antonio, TX','pickup_postal_code','78210',
    'pickup_lat',29.4106,'pickup_lng',-98.4936,'dropoff_address','6000 Broadway, San Antonio, TX','dropoff_postal_code','78209',
    'dropoff_lat',29.4760,'dropoff_lng',-98.4651,'recipient_name','Rosa M','recipient_phone','+1 210 555 0142',
    'package_count',1,'weight_grams',2500,'merchant_reference',ref,'service_category','flowers')
$$;
grant execute on function t.order_payload(text) to public;
