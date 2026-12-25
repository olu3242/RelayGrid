-- B73: dispatch holds (race-safe, expiring), event-driven replan requests, courier state read model.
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
delete from public.replan_requests;   -- the fixture steps above are events too; start the assertions from an empty queue
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');
reset role;
select t.ok((select reasons = array['courier_available'] and status = 'pending' from public.replan_requests), 'B73: courier availability requests a replan');

-- order ready coalesces into the same pending request (one per territory)
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o1', t.ready_order('B73-1')), ('o2', t.ready_order('B73-2'));
reset role;
select t.ok((select count(*) = 1 and bool_and(reasons = array['courier_available','order_ready']) from public.replan_requests where status = 'pending'),
            'B73: order-ready events coalesce into one pending request per territory');

-- courier state: predicted free time and position from home when idle
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select * from public.dispatch_courier_states()$$, 'operations only', 'B73: merchants cannot read courier states');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) = 1 and bool_and(position_source = 'home' and not held) from public.dispatch_courier_states()), 'B73: only available, eligible couriers are planned (e1 idle at home)');

-- holds: one per courier and per route; offers to others are refused while a hold is active
insert into ids values ('r1', t.plan1(t.id('o1'))), ('r2', t.plan1(t.id('o2')));
insert into ids values ('h1', public.hold_courier_for_route(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 10));
select t.throws(format($$select public.hold_courier_for_route(%L, '00000000-0000-0000-0000-0000000000e1', 10)$$, t.id('r2')), 'already held', 'B73: a courier cannot be held for two routes (race-safe unique hold)');
select t.throws(format($$select public.hold_courier_for_route(%L, '00000000-0000-0000-0000-0000000000e2', 10)$$, t.id('r1')), 'already held', 'B73: a route cannot be held for two couriers');
select t.ok((select held from public.dispatch_courier_states() where user_id = '00000000-0000-0000-0000-0000000000e1'), 'B73: a held courier is reported as held');
select public.revalidate_route_economics(t.id('r1'), 1700); select public.revalidate_route_economics(t.id('r2'), 1700);
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e2', %s)$$, t.id('r1'), t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e2')), 'held for another dispatch', 'B73: the held route is not offered to anyone else');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', %s)$$, t.id('r2'), t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1')), 'held for another dispatch', 'B73: the held courier is not offered another route');
insert into ids values ('of1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));

-- a decline releases the hold at once (no penalty) and requests a replan
reset role; update public.replan_requests set status = 'done' where status = 'pending';
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.reject_offer(t.id('of1'), 'too far today');
reset role;
select t.ok((select status = 'released' and close_reason = 'offer declined' from public.dispatch_holds where id = t.id('h1')), 'B73: declining releases the hold');
select t.ok((select 'offer_declined' = any(reasons) from public.replan_requests where status = 'pending'), 'B73: a declined offer requests a replan');

-- acceptance consumes the hold
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('h2', public.hold_courier_for_route(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', 10));
insert into ids values ('of2', public.create_route_offer(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('of2'));
reset role;
select t.ok((select status = 'consumed' from public.dispatch_holds where id = t.id('h2')), 'B73: acceptance by the held courier consumes the hold');

-- expiry: a stale hold no longer blocks; the expiry sweep closes it
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o3', t.ready_order('B73-3'));
insert into ids values ('r3', t.plan1(t.id('o3')));
insert into ids values ('h3', public.hold_courier_for_route(t.id('r3'), '00000000-0000-0000-0000-0000000000e2', 1));
reset role; update public.dispatch_holds set expires_at = now() - interval '1 second' where id = t.id('h3');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok(public.expire_dispatch_holds() = 1, 'B73: expired holds are closed by the sweep');
select t.ok((select status = 'expired' from public.dispatch_holds where id = t.id('h3')), 'B73: the hold is recorded as expired');

-- the worker claims one request at a time; completion records the result; a failure returns it to pending up to 3 attempts
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.claim_replan_request('w1')$$, 'permission denied', 'B73: only the service claims replan requests');
reset role;
select t.as_service();
create temp table claim as select public.claim_replan_request('w1') c;
reset role;
select t.ok((select (c->>'territory_id') = '20000000-0000-0000-0000-000000000001' from claim), 'B73: the worker claims the pending request');
select t.ok((select status = 'processing' and claimed_by = 'w1' from public.replan_requests where id = (select (c->>'id')::uuid from claim)), 'B73: a claimed request is processing');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.complete_replan_request((select (c->>'id')::uuid from claim), false, '{"error":"planner failed"}');
reset role;
select t.ok((select status = 'pending' from public.replan_requests where id = (select (c->>'id')::uuid from claim)), 'B73: a failed run returns the request to pending');
update public.replan_requests set status = 'processing', attempts = 3 where id = (select (c->>'id')::uuid from claim);
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.complete_replan_request((select (c->>'id')::uuid from claim), false, '{"error":"planner failed again"}');
reset role;
select t.ok((select status = 'failed' from public.replan_requests where id = (select (c->>'id')::uuid from claim)), 'B73: after three attempts the request fails visibly');

-- merchant delay and cancellation are replan events too
update public.replan_requests set status = 'done' where status = 'pending';
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.open_exception('merchant_not_ready', t.id('o3'), 'B73: flowers not wrapped yet');
reset role;
select t.ok((select 'merchant_delay' = any(reasons) from public.replan_requests where status = 'pending'), 'B73: a merchant delay requests a replan');
select t.ok((select value = '"off"' from app_private.settings where key = 'capacity_dispatch_mode'), 'B73: automatic capacity dispatch is off by default');
