-- Wave C: B23 route quality, B26 evidence objects, B28 payments/payouts/screening, B31 notifications, B30 inference governance.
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
  select public.create_route_plan(jsonb_build_object('planned_start', now() + interval '5 minutes', 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'stops', jsonb_build_array(jsonb_build_object('order_id', o, 'kind', 'pickup'), jsonb_build_object('order_id', o, 'kind', 'dropoff'))))
$$;

select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1','verified','verified','2027-12-31','synthetic');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e1', 'active', 'onboarding complete');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
select t.as_service('00000000-0000-0000-0000-0000000000f2');

-- ===== B25 offline sync receipts
insert into ids values ('o1', t.ready_order('WD-1'));
insert into ids values ('r1', t.plan1(t.id('o1')));
select public.revalidate_route_economics(t.id('r1'), 1400);
insert into ids values ('off1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off1'));

select t.ok(public.apply_offline_transition(t.id('o1'), 'assigned', 'arrived_pickup', 'off-wd-0001', now() - interval '2 hours') = 'applied',
  'B25: queued step applied with the device capture time');
select t.ok(public.apply_offline_transition(t.id('o1'), 'assigned', 'arrived_pickup', 'off-wd-0001', now() - interval '2 hours') = 'duplicate',
  'B25: replay of an applied step is a duplicate, not a conflict');
select t.ok((select count(*) = 1 from public.courier_sync_receipts where client_event_id = 'off-wd-0001'), 'B25: exactly one receipt per client_event_id');
select t.ok((select captured_at < received_at - interval '1 hour' from public.courier_sync_receipts where client_event_id = 'off-wd-0001'),
  'B25: receipt separates device capture time from server receipt time');
select t.ok(public.apply_offline_transition(t.id('o1'), 'assigned', 'arrived_pickup', 'off-wd-0002', now()) = 'conflict:arrived_pickup',
  'B25: a different step the order has moved past is reported as a conflict');
select t.throws(format($$select public.apply_offline_transition(%L, 'arrived_pickup', 'picked_up', 'off-wd-0003', now() - interval '73 hours')$$, t.id('o1')),
  'offline window', 'B25: steps captured more than 72 h ago are refused');
select t.throws(format($$select public.apply_offline_transition(%L, 'arrived_pickup', 'picked_up', 'off-wd-0004', now() + interval '1 hour')$$, t.id('o1')),
  'offline window', 'B25: future-dated capture times are refused');
select t.throws(format($$select public.apply_offline_transition(%L, 'arrived_pickup', 'picked_up', 'bad id!', now())$$, t.id('o1')),
  'malformed client_event_id', 'B25: malformed client_event_id rejected');
select t.ok((select status = 'arrived_pickup' from public.delivery_orders where id = t.id('o1')), 'B25: refused steps change nothing');

-- another courier's device cannot move this order, and cannot read its receipts
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.throws(format($$select public.apply_offline_transition(%L, 'arrived_pickup', 'picked_up', 'off-wd-e2-01', now())$$, t.id('o1')),
  'order not found', 'B25: offline sync cannot bypass courier assignment scope');
select t.throws(format($$select public.apply_offline_transition(%L, 'assigned', 'arrived_pickup', 'off-wd-e2-02', now())$$, t.id('o1')),
  'order not found', 'B25: a mismatched step from another courier reveals no order status (no oracle)');
select t.ok((select count(*) = 0 from public.courier_sync_receipts), 'B25: receipts are private to the courier (RLS)');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.courier_sync_receipts), 'B25: merchants cannot read courier receipts');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) = 1 from public.courier_sync_receipts), 'B25: dispatch can audit receipts');

-- reassigned/held orders: a stale offline step does not override operations
select public.transition_order(t.id('o1'), 'on_hold', 'merchant paused');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(public.apply_offline_transition(t.id('o1'), 'arrived_pickup', 'picked_up', 'off-wd-0005', now()) = 'conflict:on_hold',
  'B25: step queued before an operations hold surfaces as a conflict');
select t.ok((select status = 'on_hold' from public.delivery_orders where id = t.id('o1')), 'B25: hold preserved');

-- receipts are append-only and anonymous callers are refused
select t.as_service(null);
select t.throws($$update public.courier_sync_receipts set to_status = 'delivered'$$, 'append-only', 'B25: receipts are immutable');
select t.throws($$delete from public.courier_sync_receipts$$, 'append-only', 'B25: receipts cannot be deleted');
select t.throws(format($$select public.apply_offline_transition(%L, 'on_hold', 'planned', 'off-wd-svc-1', now())$$, t.id('o1')),
  'courier session required', 'B25: service path cannot fabricate courier steps');

-- G28 revoked assignment: route reassigned before the old device reconnects -> conflict:reassigned, nothing applied
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e2','verified','verified','2027-12-31','synthetic');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'active', 'onboarding complete');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o2', t.ready_order('WD-2'));
insert into ids values ('r2', t.plan1(t.id('o2')));
select public.revalidate_route_economics(t.id('r2'), 1400);
insert into ids values ('off2', public.create_route_offer(t.id('r2'), '00000000-0000-0000-0000-0000000000e2', t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e2')));
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.accept_offer(t.id('off2'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.reassign_route(t.id('r2'), 'courier unreachable');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok(public.apply_offline_transition(t.id('o2'), 'assigned', 'arrived_pickup', 'off-wd-e2-10', now() - interval '10 minutes') = 'conflict:reassigned',
  'G28: step from a device whose assignment was revoked is a conflict, not applied');
select t.ok((select count(*) = 0 from public.delivery_orders where id = t.id('o2')), 'G28: revoked courier can no longer read the order');
select t.as_service(null);
select t.ok((select status = 'planned' from public.delivery_orders where id = t.id('o2')), 'G28: revoked device did not move the order (back in planning)');
select t.ok((select count(*) = 0 from public.courier_sync_receipts where client_event_id = 'off-wd-e2-10'), 'G28: no receipt for a refused step');

