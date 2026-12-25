-- B61: courier economics enforced by the database at quote, offer, acceptance and material change; KPIs kept apart
-- from the binding policy measure. Fixtures establish prerequisites only (orders, plans, courier positions).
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
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,
    'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.plan(o uuid, minutes int, start_in interval, plan jsonb default '{}') returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', minutes, 'target_courier_pay_cents', 1500,
    'distance_source', 'approximate', 'plan', plan,
    'stops', jsonb_build_array(jsonb_build_object('order_id', o, 'kind', 'pickup'), jsonb_build_object('order_id', o, 'kind', 'dropoff'))))
$$;
create function t.econ(r uuid, c uuid, pay int) returns jsonb language sql as $$ select public.preview_offer_economics(r, c, pay) $$;

-- Couriers: e1 starts at the pickup; e2 is ~18 road miles away.
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":25}');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.5900,"home_lng":-98.6600,"service_radius_miles":40}');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1','verified','verified','2027-12-31','synthetic');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e1', 'active', 'onboarding complete');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.set_my_availability(now() - interval '5 minutes', now() + interval '8 hours');

------------------------------------------------------------------------------------------------------------------------
-- 1. Quote: the database recomputes floors from the quote's own metrics and its own distance
------------------------------------------------------------------------------------------------------------------------
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids values ('q1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B61-Q1'), 'idem-B61-Q1'));
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.record_quote(%L, 1, jsonb_build_object('pricing_version',(public.active_policy('merchant_pricing')).version,
    'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(%L)),
    'price_cents',2899,'courier_pay_cents',200,'variable_costs_cents',0,'contribution_cents',1699,'distance_source','approximate','economically_viable',true))$$,
    t.id('q1'), t.id('q1')), 'quoted courier pay 200 below minimum', 'B61: a quote paying the courier $2 is refused by the database');
select t.throws(format($$select public.record_quote(%L, 1, jsonb_build_object('pricing_version',(public.active_policy('merchant_pricing')).version,
    'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,
    'breakdown',jsonb_build_object('metrics',t.quote_metrics(%L) || '{"loaded_miles":1,"total_miles":3}'),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(%L,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true))$$,
    t.id('q1'), t.id('q1'), t.id('q1')), 'understate database distance', 'B61: a quote understating distance is refused');
select t.throws(format($$select public.record_quote(%L, 1, jsonb_build_object('pricing_version',(public.active_policy('merchant_pricing')).version,
    'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown','{}'::jsonb,
    'price_cents',2899,'courier_pay_cents',1500,'variable_costs_cents',0,'contribution_cents',399,'distance_source','approximate','economically_viable',true))$$,
    t.id('q1')), 'no courier metrics', 'B61: a quote without courier metrics is refused');
select t.ok(public.record_quote(t.id('q1'), 1, jsonb_build_object('pricing_version',(public.active_policy('merchant_pricing')).version,
    'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(t.id('q1'))),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(t.id('q1'),1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true)) is not null,
  'B61: a floor-compliant quote is recorded');

------------------------------------------------------------------------------------------------------------------------
-- 2. Offer creation: $2 for five miles, understated duration, excessive pickup, parking and tolls
------------------------------------------------------------------------------------------------------------------------
insert into ids values ('o1', t.ready_order('B61-1'));
insert into ids values ('r1', t.plan(t.id('o1'), 5, '30 minutes'));      -- planner claims 5 minutes (understated)
select t.ok((select total_miles between 4.5 and 8 from public.routes where id = t.id('r1')), 'fixture: ~5-mile route');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 200)$$, t.id('r1')),
  'guaranteed pay 200 below minimum', 'B61: a $2 offer for five miles is refused');
select t.ok((select x->'reasons' @> '["guaranteed pay 200 below minimum 700 cents"]'
            and (x->'reasons')::text like '%cents per mile%' and (x->'reasons')::text like '%cents/hour%' from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 200) x),
  'B61: the $2 offer fails the minimum, per-mile and net-hourly floors together');
select t.ok((select (x->'breakdown'->>'route_minutes_used')::int = (x->'breakdown'->>'db_route_minutes_floor')::int
                and (x->'breakdown'->>'db_route_minutes_floor')::int > 5 from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 1500) x),
  'B61: an understated planner duration is replaced by the DB drive + service floor');
select t.ok((select (x->'measures'->>'binding') = 'est_net_per_engaged_hour' and (x->'measures'->>'tips_included')::boolean = false
                and (x->'measures'->>'est_net_per_engaged_hour_cents')::int = (x->'metrics'->>'est_net_hourly_cents')::int
                and x->'measures' ? 'est_net_per_working_hour_cents_kpi' from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 1500) x),
  'B61: the binding measure under v2 (net per engaged hour, tips excluded) is distinct from the working-hour KPI');
select t.ok((select (x->'breakdown'->>'return_position_known')::boolean and (x->'breakdown'->>'total_working_minutes')::int > (x->'breakdown'->>'engaged_minutes')::int
            from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 1500) x),
  'B61: return travel is measured as working time, never mixed into the engaged-hour floor');
select t.ok((t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e2', 1500)->'reasons')::text like '%pickup repositioning%',
  'B61: excessive pickup (unpaid repositioning) mileage is refused');

insert into ids values ('o2', t.ready_order('B61-2'));
insert into ids values ('r2', t.plan(t.id('o2'), 30, '3 hours', '{"courier_expenses":{"parking_cents":300,"toll_cents":250}}'));
select t.ok((select (x->'breakdown'->>'courier_expenses_cents')::int = (x->'breakdown'->>'vehicle_cost_cents')::int + (x->'breakdown'->>'return_vehicle_cost_cents')::int + 550
                and (x->>'ok')::boolean = false and (x->'reasons')::text like '%cents%hour%'
            from t.econ(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')) x),
  'B61: parking and tolls are courier expenses: the same pay now fails the net-hourly floor');
select t.ok((select (x->'reasons')::text not like '%cents%hour%' and (x->'reasons')::text like '%route contribution%'
            from t.econ(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', greatest(t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1'), 2899)) x),
  'B61: pay that covers parking and tolls clears the courier floor (and is then caught by the platform contribution minimum)');

------------------------------------------------------------------------------------------------------------------------
-- 3. Acceptance re-checks under the policy active now; courier rejection carries no penalty
------------------------------------------------------------------------------------------------------------------------
select public.revalidate_route_economics(t.id('r1'), 1500);
insert into ids values ('off1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.reject_offer(t.id('off1'), 'too far today');
select t.ok(cardinality(app_private.courier_ineligibility('00000000-0000-0000-0000-0000000000e1')) = 0, 'B61: a courier who rejects remains eligible (no penalty)');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('off2', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
-- policy tightened after the offer was made (fixture: a stronger draft activated by the service)
reset role;
insert into public.pricing_policies (kind, version, status, params, notes)
select 'courier_compensation', 'b61-test-stronger', 'draft', params || '{"min_est_net_hourly_cents": 9000}', 'B61 test: stronger floor'
  from public.pricing_policies where kind = 'courier_compensation' and status = 'active';
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.activate_pricing_policy((select id from public.pricing_policies where version = 'b61-test-stronger'));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(public.accept_offer(t.id('off2')) is null, 'B61: an offer that no longer clears the floors is not accepted');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok((select status = 'withdrawn' and reject_reason like 'economics changed before acceptance%' and acceptance_economics->>'policy_version' = 'b61-test-stronger'
            from public.route_offers where id = t.id('off2')), 'B61: it is withdrawn with the reason and the economics under the active policy');
select t.ok((select status = 'planned' and courier_user_id is null from public.routes where id = t.id('r1')), 'B61: the route returns to planning, unassigned');
select t.ok(exists (select 1 from app_private.outbox where topic = 'offer.withdrawn' and aggregate_id = t.id('r1')::text), 'B61: the withdrawal is evented');
-- restore the original policy for the rest of the file
reset role;
update public.pricing_policies set status = 'retired' where version = 'b61-test-stronger';
update public.pricing_policies set status = 'active' where id = (select id from public.pricing_policies where kind = 'courier_compensation' and version <> 'b61-test-stronger'
                                                                   order by activated_at desc nulls last limit 1);
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('off3', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(public.accept_offer(t.id('off3')) = t.id('r1'), 'B61: a compliant offer is accepted');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok((select (acceptance_economics->>'ok')::boolean from public.route_offers where id = t.id('off3')), 'B61: acceptance economics are recorded');

------------------------------------------------------------------------------------------------------------------------
-- 4. Material change on a committed route, delayed merchant preparation, insertion
------------------------------------------------------------------------------------------------------------------------
insert into ids values ('o3', t.ready_order('B61-3')), ('o4', t.ready_order('B61-4'));
insert into ids values ('r3', public.create_route_plan(jsonb_build_object('planned_start', now() + interval '6 hours', 'est_minutes', 60,
  'target_courier_pay_cents', 2400, 'distance_source', 'approximate',
  'stops', jsonb_build_array(jsonb_build_object('order_id', t.id('o3'), 'kind', 'pickup'), jsonb_build_object('order_id', t.id('o4'), 'kind', 'pickup'),
    jsonb_build_object('order_id', t.id('o3'), 'kind', 'dropoff'), jsonb_build_object('order_id', t.id('o4'), 'kind', 'dropoff')))));
select public.revalidate_route_economics(t.id('r3'), 2400);
-- pay above the floor (2700) so that losing one of the two 2899 orders leaves the platform short of its contribution minimum
insert into ids values ('off4', public.create_route_offer(t.id('r3'), '00000000-0000-0000-0000-0000000000e1', greatest(2700, t.offer_pay(t.id('r3'), '00000000-0000-0000-0000-0000000000e1'))));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off4'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.create_route_plan(jsonb_build_object('planned_start', now(), 'est_minutes', 30, 'target_courier_pay_cents', 1500,
  'stops', jsonb_build_array(jsonb_build_object('order_id', %L, 'kind', 'pickup'), jsonb_build_object('order_id', %L, 'kind', 'dropoff'))))$$, t.id('o3'), t.id('o3')),
  '42501', 'B61: clients cannot insert stops or re-plan committed orders');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.create_route_plan(jsonb_build_object('planned_start', now(), 'est_minutes', 30, 'target_courier_pay_cents', 1500,
  'stops', jsonb_build_array(jsonb_build_object('order_id', %L, 'kind', 'pickup'), jsonb_build_object('order_id', %L, 'kind', 'dropoff'))))$$, t.id('o3'), t.id('o3')),
  'not ready_for_pickup', 'B61: an order already on a committed route cannot be inserted into another route');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.open_exception('merchant_not_ready', t.id('o3'), 'merchant preparation delayed 25 minutes');
select t.ok((select courier_pay_cents = (select guaranteed_pay_cents from public.route_offers where id = t.id('off4')) and status = 'assigned' from public.routes where id = t.id('r3')),
  'B61: delayed merchant preparation never reduces guaranteed pay or unassigns the courier');
select public.transition_order(t.id('o4'), 'cancelled', 'merchant cancelled after assignment');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.ok((select courier_pay_cents = (select guaranteed_pay_cents from public.route_offers where id = t.id('off4')) and status = 'assigned' and courier_user_id = '00000000-0000-0000-0000-0000000000e1'
                and (economic_detail->'material_change'->>'courier_pay_protected')::boolean and revenue_cents = 2899
            from public.routes where id = t.id('r3')),
  'B61: cancelling an order on a committed route keeps guaranteed pay and the courier (custody obligations unchanged)');
select t.ok(exists (select 1 from app_private.outbox where topic = 'route.contribution_shortfall' and aggregate_id = t.id('r3')::text),
  'B61: the contribution shortfall is surfaced for intervention');
select t.ok((select triggers @> array['route.contribution_shortfall'] from public.agent_definitions where code = 'GUARDIAN'),
  'B61: GUARDIAN is subscribed to contribution shortfalls');
select t.ok(exists (select 1 from public.audit_events where action = 'agent.subscriptions_granted' and entity_id = 'GUARDIAN'
                    and after_data->>'migration' = '20261223030000_b61'), 'B61: the subscription grant is audited');
