-- B27 failed-order recovery (L10), B29 responsibility-based return billing + commercial validation, B24 route revalidation.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

create function t.ready_order(ref text, org uuid default '10000000-0000-0000-0000-00000000000a',
  who uuid default '00000000-0000-0000-0000-0000000000a2') returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user(who);
  v := public.create_order(org, t.order_payload(ref), 'idem-' || ref);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user(who);
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.plan2(a uuid, b uuid, start_in interval default '1 hour') returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'plan', '{"explanation":"two orders"}'::jsonb,
    'stops', jsonb_build_array(jsonb_build_object('order_id', a, 'kind', 'pickup'), jsonb_build_object('order_id', b, 'kind', 'pickup'),
      jsonb_build_object('order_id', a, 'kind', 'dropoff'), jsonb_build_object('order_id', b, 'kind', 'dropoff'))))
$$;
create function t.plan1(o uuid, start_in interval default '1 hour') returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'stops', jsonb_build_array(jsonb_build_object('order_id', o, 'kind', 'pickup'), jsonb_build_object('order_id', o, 'kind', 'dropoff'))))
$$;
-- Fixture shortcut for decision-table tests only: a historical failed attempt on an otherwise idle order.
create function t.mark_failed_history(o uuid) returns void language sql as $$
  insert into public.order_events (order_id, organization_id, from_status, to_status, source, reason)
  select id, organization_id, 'in_transit', 'failed', 'courier', 'fixture: historical failed attempt' from public.delivery_orders where id = o
$$;

-- couriers
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1','verified','verified','2027-12-31','synthetic');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e1', 'active', 'onboarding complete');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
select t.as_service('00000000-0000-0000-0000-0000000000f2');

-- ===== B69: a route that overruns its window must not block the courier's next scan (seven-day rehearsal finding)
insert into ids values ('a1', t.ready_order('OVR-1')), ('a2', t.ready_order('OVR-2')), ('b1', t.ready_order('OVR-3')), ('b2', t.ready_order('OVR-4'));
insert into ids values ('ra', t.plan2(t.id('a1'), t.id('a2'), '5 minutes')), ('rb', t.plan2(t.id('b1'), t.id('b2'), '40 minutes'));
select public.revalidate_route_economics(t.id('ra'), 1700); select public.revalidate_route_economics(t.id('rb'), 1700);
insert into ids values ('offa', public.create_route_offer(t.id('ra'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('ra'), '00000000-0000-0000-0000-0000000000e1'))),
                       ('offb', public.create_route_offer(t.id('rb'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('rb'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('offa')); select public.accept_offer(t.id('offb'));
select public.transition_order(o, 'arrived_pickup') from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.record_custody_event(o, 'pickup_scan', 'ovr-pk-' || o, null, null, '{}', null, null, now()) from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.transition_order(o, 'picked_up') from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.transition_order(o, 'in_transit') from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.transition_order(o, 'arrived_dropoff') from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.record_custody_event(o, 'delivery_photo', 'ovr-dp-' || o, repeat('d', 64),
  'evidence/10000000-0000-0000-0000-00000000000a/' || o || '/delivery.jpg', '{}', null, null, now()) from unnest(array[t.id('a1'), t.id('a2')]) o;
select public.transition_order(t.id('a1'), 'delivered');
-- the clock has moved on: route A's window is past and route B's window has started while A is still running
reset role;
update public.capacity_reservations set during = tstzrange(now() - interval '60 minutes', now() - interval '30 minutes') where route_id = t.id('ra');
update public.capacity_reservations set during = tstzrange(now() - interval '20 minutes', now() + interval '10 minutes') where route_id = t.id('rb');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('a2'), 'delivered');
select t.ok((select status = 'completed' from public.routes where id = t.id('ra')), 'B69: overrunning route completes (the final scan is not refused)');
select t.as_service(null);
select t.ok((select upper(during) = lower((select during from public.capacity_reservations where route_id = t.id('rb')))
  from public.capacity_reservations where route_id = t.id('ra')), 'B69: overrun recorded up to the next commitment, never overlapping it');
select t.ok(exists (select 1 from app_private.outbox where topic = 'route.overran' and aggregate_id = t.id('ra')::text
  and (payload->>'next_commitment') is not null), 'B69: the overrun is disclosed as route.overran');
select t.ok(exists (select 1 from app_private.outbox where topic = 'route.completed' and aggregate_id = t.id('ra')::text),
  'B69: completion still emits route.completed (B27 completion path kept)');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('b1'), 'arrived_pickup');
select t.ok((select status = 'in_progress' from public.routes where id = t.id('rb')), 'B69: the courier starts the next route normally');
-- a route that overruns with no later commitment keeps its true finish time
select t.as_service(null);
reset role;
update public.capacity_reservations set during = tstzrange(lower(during), lower(during) + interval '1 minute') where route_id = t.id('rb');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('b2'), 'arrived_pickup');
select public.record_custody_event(o, 'pickup_scan', 'ovr-pk-' || o, null, null, '{}', null, null, now()) from unnest(array[t.id('b1'), t.id('b2')]) o;
select public.transition_order(o, 'picked_up') from unnest(array[t.id('b1'), t.id('b2')]) o;
select public.transition_order(o, 'in_transit') from unnest(array[t.id('b1'), t.id('b2')]) o;
select public.transition_order(o, 'arrived_dropoff') from unnest(array[t.id('b1'), t.id('b2')]) o;
select public.record_custody_event(o, 'delivery_photo', 'ovr-dp-' || o, repeat('d', 64),
  'evidence/10000000-0000-0000-0000-00000000000a/' || o || '/delivery.jpg', '{}', null, null, now()) from unnest(array[t.id('b1'), t.id('b2')]) o;
select public.transition_order(o, 'delivered') from unnest(array[t.id('b1'), t.id('b2')]) o;
select t.as_service(null);
select t.ok((select upper(during) > now() - interval '1 minute' from public.capacity_reservations where route_id = t.id('rb')),
  'B69: with no later commitment the reservation records the actual finish');
select t.ok(not exists (select 1 from app_private.outbox where topic = 'route.overran' and aggregate_id = t.id('rb')::text),
  'B69: no overran event when nothing was displaced');

-- ===== B69: a return closed through settle_returned_order is not a reconciliation difference (D-020 bills it via assessment)
-- (fixture only: order state is set by the superuser to model a closed return and an unrecognized delivery for the check)
select t.as_service(null);
reset role;
create temp table base as select app_private.settled_without_revenue() n; grant all on base to public;
set session_replication_role = replica;
update public.delivery_orders set status = 'closed' where id = t.id('b1');
insert into public.order_events (order_id, organization_id, from_status, to_status, source, reason)
  select id, organization_id, 'arrived_dropoff', 'returned', 'courier', 'fixture: returned to merchant' from public.delivery_orders where id = t.id('b1');
set session_replication_role = origin;
select t.ok(app_private.settled_without_revenue() = (select n from base), 'B69: a closed return is not counted as settled without revenue');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
create temp table c69 as select public.close_operating_day('2026-02-02') m; grant all on c69 to public;
select t.ok((select (m ->> 'reconciled')::boolean and (m ->> 'returns_closed')::int >= 1 from c69), 'B69: the daily close reconciles and reports the closed return');
select t.as_service(null);
reset role;
set session_replication_role = replica;
update public.delivery_orders set status = 'settled' where id = t.id('a1');
set session_replication_role = origin;
select t.ok(app_private.settled_without_revenue() = (select n from base) + 1, 'B69: a delivered order settled without revenue is still a difference');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
create temp table c70 as select public.close_operating_day('2026-02-03') m; grant all on c70 to public;
select t.ok(not (select (m ->> 'reconciled')::boolean from c70), 'B69: that difference keeps the close unreconciled');
