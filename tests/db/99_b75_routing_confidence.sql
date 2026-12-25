-- B75: routing-confidence hold (L2/L28): offers are refused when the distance basis is unavailable, too uncertain or stale.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

create function t.ready_order(ref text) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref), 'idem-' || ref);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.plan1(o uuid) returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + interval '20 minutes', 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'stops', jsonb_build_array(jsonb_build_object('order_id', o, 'kind', 'pickup'), jsonb_build_object('order_id', o, 'kind', 'dropoff'))))
$$;

-- couriers e1, e2 eligible and available
select t.as_user(u) , public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}')
  from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification(u, 'verified','verified','2027-12-31','synthetic') from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select public.set_courier_status(u, 'active', 'onboarding complete') from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o1', t.ready_order('B75-1')), ('o2', t.ready_order('B75-2')), ('o3', t.ready_order('B75-3')), ('o4', t.ready_order('B75-4'));
insert into ids values ('r1', t.plan1(t.id('o1'))), ('r2', t.plan1(t.id('o2'))), ('r3', t.plan1(t.id('o3'))), ('r4', t.plan1(t.id('o4')));
select public.revalidate_route_economics(t.id(k), 1500) from unnest(array['r1','r2','r3','r4']) k;

-- no quality record: the DB approximate basis (±25%) is within policy, so pre-B75 routes keep working
select t.ok((select c->>'status' = 'ok' and not (c->>'recorded')::boolean and (c->>'uncertainty_pct')::numeric = 25 and c->>'source' = 'db_approximate'
              from public.routing_confidence(t.id('r1')) c), 'B75: an unrecorded approximate route is offerable (default ±25% band)');

-- UNAVAILABLE: held, offer refused at the table (every offer path)
select public.record_route_quality(t.id('r1'), jsonb_build_object('distance_quality','UNAVAILABLE','duration_quality','UNAVAILABLE',
  'source','osrm:test','computed_at', now(),'provider_status','timeout','uncertainty_pct',100,'fallback_reason','provider timeout'));
select t.ok((select c->>'status' = 'hold' and c->'reasons' ? 'distance unavailable: the pay basis cannot be protected' from public.routing_confidence(t.id('r1')) c),
  'B75: UNAVAILABLE distance is held');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', %s)$$, t.id('r1'), t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')),
  'routing confidence hold: distance unavailable', 'B75: no offer is created on an UNAVAILABLE distance');
reset role;
select t.ok((select count(*) = 0 from public.route_offers where route_id = t.id('r1')), 'B75: the refused offer left no row');
select t.ok((select status = 'planned' from public.routes where id = t.id('r1')), 'B75: a held route stays planned (not cancelled, not offered)');

-- uncertainty above the limit (35%) is held; within the limit is offered
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.record_route_quality(t.id('r2'), jsonb_build_object('distance_quality','APPROXIMATE','duration_quality','APPROXIMATE',
  'distance_miles', 3, 'source','approx:test','computed_at', now(),'provider_status','ok','uncertainty_pct',40));
select t.ok((select c->>'status' = 'hold' and c->'reasons' ? 'distance uncertainty 40% exceeds the 35% limit' and (c->>'pay_basis_upper_miles')::numeric > (c->>'pay_basis_miles')::numeric
              from public.routing_confidence(t.id('r2')) c), 'B75: a ±40% band is held and the upper-bound basis is disclosed');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', %s)$$, t.id('r2'), t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1')),
  'exceeds the 35% limit', 'B75: an over-uncertain distance is not offered');
create temp table m2 as select total_miles from public.routes where id = t.id('r2'); grant all on m2 to public;
select public.record_route_quality(t.id('r2'), jsonb_build_object('distance_quality','ROAD_NETWORK_LOCAL','duration_quality','APPROXIMATE',
  'distance_miles', 1, 'source','osrm:test','computed_at', now(),'provider_status','ok','uncertainty_pct',5));
select t.ok((select c->>'status' = 'ok' and c->>'quality' = 'ROAD_NETWORK_LOCAL' from public.routing_confidence(t.id('r2')) c),
  'B75: a re-measured ±5% estimate clears the hold');
select t.ok((select r.total_miles = m2.total_miles from public.routes r, m2 where r.id = t.id('r2')), 'B75: clearing the hold never lowered the pay basis');
insert into ids values ('of2', public.create_route_offer(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1')));
select t.ok(t.id('of2') is not null, 'B75: the confident route is offered');

-- stale: a measurement older than max_age (180 min) is held until refreshed
select public.record_route_quality(t.id('r3'), jsonb_build_object('distance_quality','ROAD_NETWORK_LOCAL','duration_quality','APPROXIMATE',
  'distance_miles', 3, 'source','osrm:test','computed_at', now() - interval '4 hours','provider_status','ok','uncertainty_pct',5));
select t.ok((select c->>'status' = 'hold' and (c->>'stale')::boolean and (c->>'age_minutes')::numeric >= 240 from public.routing_confidence(t.id('r3')) c),
  'B75: a 4 h old estimate is stale and held');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e2', %s)$$, t.id('r3'), t.offer_pay(t.id('r3'), '00000000-0000-0000-0000-0000000000e2')),
  'stale', 'B75: a stale estimate is not offered');
select t.ok((select r->>'reported' = 'true' from public.report_routing_hold(t.id('r3')) r), 'B75: the hold is reported');
select t.ok((select r->>'deduplicated' = 'true' from public.report_routing_hold(t.id('r3')) r), 'B75: a repeat report within the hour is deduplicated');
reset role;
select t.ok((select count(*) = 1 from app_private.outbox where topic = 'route.routing_hold' and aggregate_id = t.id('r3')::text), 'B75: one route.routing_hold event');
select t.ok((select count(*) = 1 from public.audit_events where action = 'route.routing_hold' and entity_id = t.id('r3')::text), 'B75: the hold is audited');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok((select r->>'reported' = 'false' and r->>'status' = 'ok' from public.report_routing_hold(t.id('r4')) r), 'B75: a confident route reports no hold');

-- policy is a setting (founder-tunable); widening it is explicit
reset role;
update app_private.settings set value = jsonb_set(value, '{max_age_minutes}', '300') where key = 'routing_confidence';
select t.ok((select c->>'status' = 'ok' from app_private.routing_confidence(t.id('r3')) c), 'B75: the age limit is read from settings');
update app_private.settings set value = jsonb_set(value, '{max_age_minutes}', '180') where key = 'routing_confidence';

-- SIMULATED distances are never a pay basis in live dispatch
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.record_route_quality(t.id('r4'), jsonb_build_object('distance_quality','SIMULATED','duration_quality','SIMULATED',
  'distance_miles', 3, 'source','synthetic-grid','computed_at', now(),'provider_status','ok','uncertainty_pct',5,'fallback_reason','synthetic'));
select t.ok((select c->>'status' = 'ok' from public.routing_confidence(t.id('r4')) c), 'B75: SIMULATED is allowed in simulation dispatch mode');
reset role;
update app_private.settings set value = '"live"' where key = 'dispatch_mode';
select t.ok((select c->>'status' = 'hold' and c->'reasons' ? 'simulated distances are not a pay basis in live dispatch' from app_private.routing_confidence(t.id('r4')) c),
  'B75: SIMULATED is held in live dispatch mode');
update app_private.settings set value = '"simulation"' where key = 'dispatch_mode';

-- access
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.routing_confidence(%L)$$, t.id('r1')), 'operations only', 'B75: merchants cannot read routing confidence');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws(format($$select public.report_routing_hold(%L)$$, t.id('r1')), 'permission denied', 'B75: couriers cannot report holds (service only)');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select c->>'status' = 'hold' from public.routing_confidence(t.id('r1')) c), 'B75: finance can read routing confidence');
reset role;
