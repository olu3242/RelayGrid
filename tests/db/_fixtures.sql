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

-- B61: record_quote re-checks courier floors from the quote's metrics, as the pricing engine produces them. Fixtures build
-- the same metrics from the order's coordinates (2 mi expected repositioning, the engine default) and never quote courier
-- pay below the floors; the asserted behaviour of each test is unchanged.
create function t.quote_metrics(o uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('loaded_miles', l, 'repositioning_miles', 2, 'total_miles', l + 2,
           'est_minutes', ceil((l + 2) / (pr->>'avg_speed_mph')::numeric * 60 + 2 * (pr->>'service_minutes_per_stop')::numeric + (pr->>'included_wait_minutes')::int)::int,
           'vehicle_cost_cents_per_mile', (c->>'default_vehicle_cost_cents_per_mile')::int)
    from public.delivery_orders d,
         lateral (select app_private.road_miles(d.pickup_lat, d.pickup_lng, d.dropoff_lat, d.dropoff_lng) l) m,
         lateral (select (public.active_policy('merchant_pricing')).params pr, (public.active_policy('courier_compensation')).params c) p
   where d.id = o
$$;
create function t.floor_pay(o uuid, stated int) returns int language sql stable as $$
  select greatest(stated, (c->>'min_guaranteed_cents')::int, ceil((m->>'total_miles')::numeric * (c->>'min_cents_per_total_mile')::int)::int,
                  ceil((c->>'min_est_net_hourly_cents')::int * (m->>'est_minutes')::int / 60.0 + (m->>'total_miles')::numeric * (m->>'vehicle_cost_cents_per_mile')::int)::int + 1,
                  -- B74 working-hour floor incl. the conservative attributable return (same bound as quote_courier_floor_reasons)
                  case when c ? 'min_est_net_working_hourly_cents' then
                    ceil((c->>'min_est_net_working_hourly_cents')::int * ((m->>'est_minutes')::int + ceil(r / (pr->>'avg_speed_mph')::numeric * 60)) / 60.0
                         + ((m->>'total_miles')::numeric + r) * (m->>'vehicle_cost_cents_per_mile')::int)::int + 2 else 0 end)
    from (select t.quote_metrics(o) m, (public.active_policy('courier_compensation')).params c, (public.active_policy('merchant_pricing')).params pr) x,
         lateral (select round(least((c->>'max_attributable_return_miles')::numeric, (m->>'loaded_miles')::numeric + 2)
                         * coalesce((c->>'attributable_return_bps')::int, 10000) / 10000.0, 2) r) y
$$;
grant execute on function t.quote_metrics(uuid), t.floor_pay(uuid, int) to public;
-- B74: smallest pay that clears every courier floor for (route, courier) under the ACTIVE policy (closed form from
-- offer_economics). Positive dispatch fixtures use it instead of a hard-coded amount; negative tests keep their amounts.
create function t.offer_pay(r uuid, c uuid) returns int language sql stable security definer as $$
  select (app_private.offer_economics(r, c, 1)->'metrics'->>'min_floor_pay_cents')::int
$$;
grant execute on function t.offer_pay(uuid, uuid) to public;
