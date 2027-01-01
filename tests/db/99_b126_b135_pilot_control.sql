-- B127-B134: route additions, prices by time, live progress, learning, pickup readiness, rescues, sign-up, pilot page.
\ir _helpers.sql
\ir _fixtures.sql
\set HQ 00000000-0000-0000-0000-0000000000f1
\set OPS 00000000-0000-0000-0000-0000000000f2
\set DISP 00000000-0000-0000-0000-0000000000a2
\set PEARL 00000000-0000-0000-0000-0000000000b1
\set EVE 00000000-0000-0000-0000-0000000000e1
\set EZRA 00000000-0000-0000-0000-0000000000e2
\set ORG 10000000-0000-0000-0000-00000000000a
\set TERR 20000000-0000-0000-0000-000000000001
create function t.hq() returns void language sql as $$ select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}') $$;
create function t.on(k text, v boolean default true) returns void language plpgsql as $$ begin perform t.hq(); perform public.set_switch(k, v, 'database test'); perform t.as_service(); end $$;
create function t.priced(ref text, s timestamptz default null, e timestamptz default null) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref) || jsonb_build_object('window_start', s, 'window_end', e), 'b126-key-' || ref);
  perform t.as_service();
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object('pricing_version', (public.active_policy('merchant_pricing')).version,
    'compensation_version', (public.active_policy('courier_compensation')).version, 'inputs', '{}'::jsonb, 'breakdown', jsonb_build_object('metrics', t.quote_metrics(v)),
    'price_cents', 2899, 'courier_pay_cents', t.floor_pay(v, 1300), 'variable_costs_cents', 0, 'contribution_cents', 599, 'distance_source', 'approximate', 'economically_viable', true));
  return v;
end $$;
create function t.ready(ref text, s timestamptz default null, e timestamptz default null) returns uuid language plpgsql as $$
declare v uuid := t.priced(ref, s, e);
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2'); perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup'); perform t.as_service(); return v;
end $$;
create function t.stops(orders uuid[], at timestamptz) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object('order_id', o, 'kind', k, 'planned_eta', at + make_interval(mins => 10 * rn::int)) order by rn)
    from (select o, k, row_number() over (order by kn, n) rn from unnest(orders) with ordinality u(o, n), (values (1, 'pickup'), (2, 'dropoff')) v(kn, k)) s $$;
create function t.plan(orders uuid[], start_in interval default '0') returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', 30, 'target_courier_pay_cents', 1300, 'distance_source', 'approximate', 'stops', t.stops(orders, now() + start_in))) $$;
create function t.assign(r uuid, c uuid, extra int default 0) returns uuid language plpgsql as $$
declare v uuid; p int;
begin
  perform t.as_service(); p := (app_private.offer_economics(r, c, 1)->'metrics'->>'min_floor_pay_cents')::int + extra;
  perform public.revalidate_route_economics(r, p); v := public.create_route_offer(r, c, p);
  perform t.as_user(c); perform public.accept_offer(v); perform t.as_service(); return v;
end $$;
create function t.go(c uuid, o uuid, variadic states text[]) returns void language plpgsql as $$
declare x text;
begin
  perform t.as_user(c);
  foreach x in array states loop
    if x = 'picked_up' then perform public.record_custody_event(o, 'pickup_scan', 'scan-' || c || o, null, null, '{}', null, null, now()); end if;
    if x = 'delivered' then perform public.record_custody_event(o, 'delivery_photo', 'photo-' || o, repeat('a', 64), 'evidence/10000000-0000-0000-0000-00000000000a/' || o || '/p.jpg', '{}', null, null, now()); end if;
    perform public.transition_order(o, x);
  end loop;
  perform t.as_service();
end $$;
create function t.st(o uuid) returns text language sql stable security definer as $$ select status from public.delivery_orders where id = o $$;
grant execute on all functions in schema t to public;
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';
select t.as_user(u), public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}') from unnest(array[:'EVE', :'EZRA']::uuid[]) u;
select t.as_service();
update public.courier_profiles set status = 'active', document_status = 'verified', insurance_status = 'verified', verification_source = 'synthetic', eligibility_expires_on = current_date + 300;
select t.as_user(u), public.set_my_availability(now() - interval '1 hour', now() + interval '10 hours') from unnest(array[:'EVE', :'EZRA']::uuid[]) u;
select t.as_service();

select t.ok((select bool_and(not app_private.switch_on(k)) from unnest(array['route_additions','time_pricing','live_progress','pickup_readiness','merchant_signup','intake_limits']) k), 'switches: the six new ones are off after the migration');

-- ---------------------------------------------------------------- B127
select t.ready('A1') as a1 \gset
select t.ready('A2', null, now() + interval '4 hours') as a2 \gset
select t.plan(array[:'a1']::uuid[], '30 minutes') as r1 \gset
select t.assign(:'r1', :'EVE') as f1 \gset
select courier_pay_cents as pay1, (jsonb_build_object('planned_start', planned_start, 'est_minutes', 55, 'added_variable_cents', 120, 'stops', t.stops(array[:'a1', :'a2']::uuid[], planned_start)))::text as joined from public.routes where id = :'r1' \gset
select t.throws(format('select public.propose_route_addition(%L, %L, %L, 500)', :'r1', :'a2', :'joined'), 'switched off', 'B127: nothing is added while it is off');
select t.on('route_additions');
select t.as_user(:'OPS'); select t.throws(format('select public.propose_route_addition(%L, %L, %L, 500)', :'r1', :'a2', :'joined'), '42501', 'B127: only the planning service proposes'); select t.as_service();
select t.ok(public.propose_route_addition(:'r1', :'a2', jsonb_set(:'joined'::jsonb, '{stops}', (:'joined'::jsonb->'stops') - 0), 500)->>'reason' like '%leaves out a stop%', 'B127: a plan that forgets a stop is refused');
update public.delivery_orders set window_end = now() + interval '20 minutes' where id = :'a2';
select t.ok(public.propose_route_addition(:'r1', :'a2', :'joined', 500)->>'reason' like '%late%', 'B127: so is one that makes an order late');
update public.delivery_orders set window_end = now() + interval '4 hours' where id = :'a2';
select public.propose_route_addition(:'r1', :'a2', :'joined', 400) as p \gset
select t.ok((:'p'::jsonb->>'ok')::boolean and (:'p'::jsonb->>'pay_cents')::int >= :pay1 + 400, 'B127: the courier is asked, for more money');
select t.ok((select count(*) = 2 from public.route_stops where route_id = :'r1') and t.st(:'a2') = 'ready_for_pickup' and (select courier_pay_cents = :pay1 from public.routes where id = :'r1'), 'B127: and until the answer nothing changes');
select t.ok(public.propose_route_addition(:'r1', :'a2', :'joined', 400)->>'reason' like '%already being asked%', 'B127: one question at a time');
select (:'p'::jsonb->>'id') as add1 \gset
select t.as_user(:'EZRA'); select t.ok((select count(*) = 0 from public.route_additions), 'B127: another courier does not see it'); select t.throws(format('select public.answer_route_addition(%L, true)', :'add1'), 'request not found', 'B127: nor answer it');
select t.as_user(:'EVE'); select t.ok(public.answer_route_addition(:'add1', true) = 'accepted', 'B127: the courier agrees'); select t.as_service();
select t.ok((select r.courier_pay_cents = (:'p'::jsonb->>'pay_cents')::int and r.revenue_cents = 2 * 2899 and r.est_minutes >= 55 and r.variable_costs_cents = 120 from public.routes r where r.id = :'r1') and t.st(:'a2') = 'assigned'
  and (select count(*) = 4 and max(seq) = 4 from public.route_stops where route_id = :'r1'), 'B127: the order is on the route, with the new pay');
select t.ok((select f.guaranteed_pay_cents = r.courier_pay_cents and (f.acceptance_economics->>'ok')::boolean from public.route_offers f join public.routes r on r.id = f.route_id where f.id = :'f1')
  and (select before->>'offer' = :'f1' from public.route_additions where id = :'add1'), 'B127: the agreement shows the new pay and the old one is kept');
select t.ok((select upper(during) - lower(during) >= interval '55 minutes' from public.capacity_reservations where route_id = :'r1'), 'B127: the courier''s time is held for the longer route');
select t.ready('A3') as a3 \gset
select (select jsonb_build_object('planned_start', planned_start, 'est_minutes', 80, 'stops', t.stops(array[:'a1', :'a2', :'a3']::uuid[], planned_start))::text from public.routes where id = :'r1') as joined3 \gset
select public.propose_route_addition(:'r1', :'a3', :'joined3', 300)->>'id' as add2 \gset
select t.as_user(:'EVE'); select t.ok(public.answer_route_addition(:'add2', false) = 'declined', 'B127: the courier may say no'); select t.as_service();
select t.ok(t.st(:'a3') = 'ready_for_pickup' and (select courier_pay_cents = (:'p'::jsonb->>'pay_cents')::int from public.routes where id = :'r1') and (select status = 'accepted' from public.route_offers where id = :'f1'), 'B127: and loses nothing');
select t.ok(public.propose_route_addition(:'r1', :'a3', :'joined3', 900)->>'reason' like '%declined%', 'B127: the same order is not asked again');
select t.ready('A4') as a4 \gset
select public.propose_route_addition(:'r1', :'a4', replace(:'joined3', :'a3', :'a4')::jsonb, 300)->>'id' as add3 \gset
update public.route_additions set expires_at = now() - interval '1 second' where id = :'add3';
select (public.pilot_sweep()->>'expired')::int as n \gset
select t.ok(:n = 1 and (select status = 'expired' from public.route_additions where id = :'add3'), 'B127: a question nobody answers ends by itself');
update public.route_additions set status = 'open', expires_at = now() + interval '5 minutes', responded_at = null where id = :'add3';
select t.go(:'EVE', :'a1', 'arrived_pickup');
select t.as_user(:'EVE'); select t.ok(public.answer_route_addition(:'add3', true) = 'withdrawn', 'B127: once the route has started nothing joins it'); select t.as_service();

-- ---------------------------------------------------------------- B129 and B131
select t.ok((select arrived_at is not null and completed_at is null from public.route_stops where route_id = :'r1' and order_id = :'a1' and kind = 'pickup'), 'B129: a scan leaves its time on the stop');
select t.ok((select count(*) = 0 from public.route_stops where expected_at is not null), 'B129: arrival times stay as planned while it is off');
select t.as_user(:'DISP'); select t.throws(format('select public.set_pickup_ready(%L, 20)', :'a2'), 'switched off', 'B131: off'); select t.as_user(:'EVE'); select t.throws(format('select public.share_position(%L, 29.42, -98.48)', :'r1'), 'switched off', 'B129: sharing is off too'); select t.as_service();
select t.on('live_progress'); select t.on('pickup_readiness');
select t.as_user(:'PEARL'); select t.throws(format('select public.set_pickup_ready(%L, 20)', :'a2'), 'order not found', 'B131: another merchant cannot');
select t.as_user(:'DISP'); select t.throws(format('select public.set_pickup_ready(%L, 999)', :'a2'), '0 to 240', 'B131: no more than four hours'); select public.set_pickup_ready(:'a2', 90, 'oven broke'); select t.as_service();
select t.ok((select expected_at >= now() + interval '89 minutes' from public.route_stops where route_id = :'r1' and order_id = :'a2' and kind = 'pickup')
  and (select expected_at > now() + interval '89 minutes' from public.route_stops where route_id = :'r1' and order_id = :'a1' and kind = 'dropoff'), 'B131: a delay moves the pickup and everything after it');
select t.as_user(:'EVE'); select t.ok((select ready_at > now() + interval '80 minutes' from public.pickup_readiness where order_id = :'a2'), 'B131: the courier sees it'); select t.as_user(:'EZRA'); select t.ok((select count(*) = 0 from public.pickup_readiness), 'B131: another courier does not');
select t.as_user(:'DISP'); select public.set_pickup_ready(:'a2'); select t.as_service();
select t.ok((select expected_at < now() + interval '30 minutes' from public.route_stops where route_id = :'r1' and order_id = :'a2' and kind = 'pickup'), 'B131: and ready moves it back');
select t.go(:'EVE', :'a1', 'picked_up'); select t.go(:'EVE', :'a2', 'arrived_pickup', 'picked_up', 'in_transit'); select t.go(:'EVE', :'a1', 'in_transit');
select t.as_user(:'EZRA'); select t.throws(format('select public.share_position(%L, 29.42, -98.48)', :'r1'), 'route not found', 'B129: only the route''s own courier shares');
select t.as_user(:'EVE'); select public.share_position(:'r1', 29.4412345, -98.4812345); select public.share_position(:'r1', 29.4512345, -98.4712345);
select t.ok((select count(*) = 1 and min(lat) = 29.451 from public.courier_positions), 'B129: one position is kept, about 100 metres exact');
select t.ok(public.my_data_export()->'shared_location'->>'lat' = '29.451', 'B129: it is in the courier''s own data copy');
select public.stop_sharing(); select t.ok((select count(*) = 0 from public.courier_positions), 'B129: turning it off deletes the place at once'); select public.share_position(:'r1', 29.4512345, -98.4712345);
select t.as_user(:'DISP'); select t.ok(public.person_name(:'EVE') is null, 'names: a merchant cannot look people up'); select t.ok((select count(*) = 0 from public.courier_positions), 'B129: merchants never see it'); select t.as_service();
select t.as_user(:'DISP'); select public.create_tracking_link(:'a2') as tok \gset
select t.as_service();
select t.ok((public.get_tracking(:'tok')->'arrival'->>'stops_before')::int = 0 and public.get_tracking(:'tok')->'arrival'->>'at' is not null and public.get_tracking(:'tok')::text not like '%29.45%', 'B129: the recipient sees when and how many stops first (two parcels for one door are one stop), not where');
select t.go(:'EVE', :'a1', 'arrived_dropoff', 'delivered'); select t.go(:'EVE', :'a2', 'arrived_dropoff', 'delivered');
select t.ok((select status = 'completed' from public.routes where id = :'r1') and (select count(*) = 0 from public.courier_positions), 'B129: when the route ends the position is deleted');
select t.ok((select bool_and(arrived_at is not null and completed_at is not null) from public.route_stops where route_id = :'r1'), 'B130: every stop has its real times');
-- three long waits at one merchant
update public.route_stops set arrived_at = completed_at - interval '40 minutes' where route_id = :'r1' and kind = 'pickup';
select t.as_user(:'DISP'); select t.ok((select pickups = 2 and long_waits = 2 and not repeated and typical_minutes = 40 from public.pickup_waits()), 'B131: waits are counted for the merchant');
select t.as_user(:'PEARL'); select t.ok((select count(*) = 0 from public.pickup_waits()), 'B131: other merchants do not see them'); select t.as_service();

-- ---------------------------------------------------------------- B132
select t.ready('R1') as x1 \gset
select t.ready('R2') as x2 \gset
select t.ready('R3') as x3 \gset
select t.plan(array[:'x1', :'x2', :'x3']::uuid[]) as r2 \gset
select t.assign(:'r2', :'EVE', 300) as f2 \gset
select courier_pay_cents as pay2 from public.routes where id = :'r2' \gset
select t.as_user(:'EVE'); select t.throws(format('select public.rescue_route(%L, %L)', :'r2', 'flat tyre'), 'under way', 'B132: before it starts a route is released, not rescued'); select t.as_service();
select t.go(:'EVE', :'x1', 'arrived_pickup', 'picked_up', 'in_transit'); select t.go(:'EVE', :'x2', 'arrived_pickup', 'picked_up', 'in_transit'); select t.go(:'EVE', :'x1', 'arrived_dropoff', 'delivered');
select t.as_user(:'EZRA'); select t.throws(format('select public.rescue_route(%L, %L)', :'r2', 'flat tyre'), 'route not found', 'B132: not by another courier');
select t.as_user(:'DISP'); select t.throws(format('select public.rescue_route(%L, %L)', :'r2', 'flat tyre'), 'route not found', 'B132: nor by a merchant');
select t.as_user(:'EVE'); select public.rescue_route(:'r2', 'flat tyre on Broadway') as x \gset
select t.as_service();
select (:'x'::jsonb->>'new_route') as r3 \gset
select t.ok((:'x'::jsonb->>'held')::int = 1 and (:'x'::jsonb->>'sent_back')::int = 1 and t.st(:'x2') = 'planned' and t.st(:'x3') = 'ready_for_pickup', 'B132: the parcel on board gets a new route, the other one goes back to the pool');
select t.ok((select status = 'completed' from public.routes where id = :'r2') and not exists (select 1 from public.capacity_reservations c where c.route_id = :'r2' and c.during && tstzrange(now() + interval '1 minute', null)), 'B132: the first route is closed');
select t.ok((select count(*) = 2 and bool_and(lat between 29.47 and 29.48) from public.route_stops where route_id = :'r3'), 'B132: the handover is where the courier is');
select t.ok((select sum(-l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where l.account_code = '2000' and l.courier_user_id = :'EVE' and e.idempotency_key in ('courier:' || :'x2' || ':' || :'r2', 'rescue:' || :'r2')) + (select pay_cents from app_private.route_order_pay(:'r2', :'x1')) = (:'x'::jsonb->>'paid_cents')::int
  and (:'x'::jsonb->>'paid_cents')::int between 2 * (:pay2 / 3) - 1 and :pay2, 'B132: the first courier is paid for what they delivered and carried');
select t.ok(not exists (select 1 from public.courier_availability where courier_user_id = :'EVE' and during @> now() + interval '1 minute'), 'B132: and gets no new offers until they add hours');
select t.as_user(:'OPS'); select t.throws(format('select public.cancel_route_plan(%L, %L)', :'r3', 'not needed'), 'a courier is holding this parcel', 'B132: nobody can put a parcel that is on the road back in the shop'); select t.as_service();
select t.throws(format('select public.rescue_route(%L, %L)', :'r2', 'flat tyre'), 'under way', 'B132: once is enough');
select t.assign(:'r3', :'EZRA') as f3 \gset
select t.as_user(:'EZRA'); select t.ok((select not giving and parcels = 1 and other_name is not null from public.my_handovers()), 'B132: the new courier sees whom to meet');
select t.as_user(:'EVE'); select t.ok((select giving and taken from public.my_handovers()), 'B132: so does the first one'); select t.as_user(:'DISP'); select t.ok((select count(*) = 0 from public.my_handovers()), 'B132: nobody else');
select t.as_user(:'EZRA'); select public.transition_order(:'x2', 'arrived_pickup');
select t.throws(format('select public.transition_order(%L, %L)', :'x2', 'picked_up'), 'pickup scan', 'B132: the first courier''s scan does not count for the second'); select t.as_service();
select t.go(:'EZRA', :'x2', 'picked_up');
select t.ok((select status = 'handed_over' and handed_over_at is not null from public.route_rescues where route_id = :'r2'), 'B132: the scan completes the handover');
select t.go(:'EZRA', :'x2', 'in_transit', 'arrived_dropoff', 'delivered');
select t.ok((select count(*) = 2 from public.custody_events where order_id = :'x2' and kind = 'pickup_scan') and t.st(:'x2') in ('delivered','settled','closed'), 'B132: the chain of custody shows both couriers');
select t.ok((select count(*) = 1 from public.journal_entries where idempotency_key = 'courier:' || :'x2' || ':' || :'r2'), 'B132: one payment for carrying, whatever happens after');

-- ---------------------------------------------------------------- B128
select (((now() at time zone 'America/Chicago')::date + 1) + time '12:00') at time zone 'America/Chicago' as noon \gset
select t.as_user(:'EZRA'); select public.set_my_availability(:'noon', :'noon'::timestamptz + interval '4 hours');
select t.as_service(); select t.ok(public.time_price(:'noon', :'noon'::timestamptz + interval '5 hours') is null, 'B128: off: the time does not change the price');
select t.on('delivery_promise'); select t.priced('T0', :'noon', :'noon'::timestamptz + interval '2 hours') as t0 \gset
select t.as_user(:'DISP'); select public.move_order_time(:'t0', :'noon'::timestamptz + interval '2 hours', :'noon'::timestamptz + interval '4 hours'); select t.ok(t.st(:'t0') = 'quoted', 'B128: off: moving keeps the price'); select t.as_service();
select t.on('time_pricing');
select t.ok((public.time_price(:'noon', :'noon'::timestamptz + interval '4 hours')->>'bps')::int = -1000, 'B128: a wide time costs less');
select t.ok(public.time_price(:'noon', :'noon'::timestamptz + interval '2 hours') is null, 'B128: a normal one the same');
select t.ok(public.time_price(:'noon', :'noon'::timestamptz + interval '1 hour')->>'kind' = 'tight', 'B128: a tight one more');
select t.as_user(:'DISP'); select public.move_order_time(:'t0', :'noon', :'noon'::timestamptz + interval '4 hours');
select t.ok((select status = 'draft' and quoted_price_cents is null from public.delivery_orders where id = :'t0'), 'B128: another time needs another price');
select t.ok((select kind = 'wide' and bps = -1000 from public.delivery_time_options(5) limit 1) and (select bool_or(kind is null and bps = 0) from public.delivery_time_options(12)), 'B128: the merchant sees what each time does to the price'); select t.as_service();
select t.priced('T' || i, :'noon', :'noon'::timestamptz + interval '2 hours') from generate_series(1, 3) i;
select t.as_user(:'DISP'); select public.transition_order(id, 'confirmed') from public.delivery_orders where merchant_reference in ('T1','T2','T3'); select t.as_service();
select t.ok(public.time_price(:'noon', :'noon'::timestamptz + interval '2 hours')->>'kind' = 'busy', 'B128: a nearly full time costs more');
select t.as_user(:'OPS'); select t.throws('select public.set_time_prices(''{"wide_off_bps":500,"tight_add_bps":0,"busy_add_bps":0,"busy_from_pct":80}'', ''database test'')', 'owner/admin only', 'B128: a dispatcher cannot change them');
select t.hq(); select t.throws('select public.set_time_prices(''{"wide_off_bps":9000,"tight_add_bps":0,"busy_add_bps":0,"busy_from_pct":80}'', ''database test'')', '0 to 30 percent', 'B128: nor an owner by too much');
select public.set_time_prices('{"wide_off_bps":500,"tight_add_bps":0,"busy_add_bps":0,"busy_from_pct":80}', 'database test'); select t.as_service();
select t.ok((public.time_price(:'noon', :'noon'::timestamptz + interval '4 hours')->>'bps')::int = -500, 'B128: the owner''s numbers are used');

-- ---------------------------------------------------------------- B130
select t.as_user(:'DISP'); select t.throws('select public.plan_and_reality()', 'platform staff only', 'B130: merchants do not see it');
select t.as_user(:'OPS'); select t.ok((select bool_and(m->'suggest' = 'null'::jsonb) from jsonb_array_elements(public.plan_and_reality()->'measures') m), 'B130: a few stops suggest nothing'); select t.as_service();
-- 32 finished trips of the same real drive, each taking 20 minutes to drive and 3 at the door
insert into public.routes (territory_id, status, planned_start, est_minutes, total_miles, revenue_cents, target_courier_pay_cents, distance_source, plan, courier_user_id, courier_pay_cents)
  select :'TERR', 'completed', now() - interval '3 days', 40, 7, 0, 700, 'approximate', jsonb_build_object('n', i), :'EZRA', 700 from generate_series(1, 32) i;
insert into public.route_stops (route_id, seq, order_id, kind, address, lat, lng, planned_eta, arrived_at, completed_at)
  select r.id, k, :'a1', case k when 1 then 'pickup' else 'dropoff' end, 'x', case k when 1 then 29.4106 else 29.4760 end, case k when 1 then -98.4936 else -98.4651 end,
    now() - interval '3 days' + case k when 2 then interval '4 minutes' else '0' end, now() - interval '3 days' + case k when 2 then interval '24 minutes' else '0' end, now() - interval '3 days' + case k when 2 then interval '27 minutes' else '4 minutes' end
    from public.routes r, generate_series(1, 2) k where r.plan ? 'n';
select t.as_user(:'OPS'); select public.plan_and_reality() as real \gset
select (select (m->>'suggest')::numeric from jsonb_array_elements(:'real'::jsonb->'measures') m where m->>'key' = 'avg_speed_mph') as mph, (select (m->>'suggest')::numeric from jsonb_array_elements(:'real'::jsonb->'measures') m where m->>'key' = 'risk_minutes') as risk \gset
select t.ok(:mph between 15 and 21 and (select (m->>'suggest')::numeric = 3 from jsonb_array_elements(:'real'::jsonb->'measures') m where m->>'key' = 'service_minutes_per_stop'), 'B130: real speed and time at the door are suggested');
select t.throws(format('select public.take_suggestion(''avg_speed_mph'', %s, ''real days'')', :mph), 'owner only', 'B130: only the owner takes one');
select t.hq(); select t.throws('select public.take_suggestion(''avg_speed_mph'', 44, ''real days'')', 'no longer current', 'B130: and only what the numbers say');
select t.ok(public.take_suggestion('avg_speed_mph', :mph, 'real days') = 'draft' and public.take_suggestion('service_minutes_per_stop', 3, 'real days') = 'draft', 'B130: prices get a draft, not a change'); select t.as_service();
select t.ok((select count(*) = 1 and bool_and((params->>'avg_speed_mph')::numeric = :mph and (params->>'service_minutes_per_stop')::int = 3) from public.pricing_policies where status = 'draft' and version like 'real-days-%')
  and ((public.active_policy('merchant_pricing')).params->>'avg_speed_mph')::numeric = 22, 'B130: two suggestions make one draft and today''s prices stay');

-- ---------------------------------------------------------------- B133
select t.as_user(null); select t.ok(not public.signup_open(), 'B133: sign-up is closed');
select '{"business_name":"Casa Flores","contact_name":"Ana","contact_email":"ana@casa.test","contact_phone":"210 555 0100","postal_code":"78209","category":"florist","est_daily_orders":"6","consent_to_contact":true,"pickup_address":"1 Broadway, San Antonio, TX"}' as app \gset
select t.throws(format('select public.submit_merchant_application(%L)', :'app'), 'not open', 'B133: nothing is taken while it is off'); select t.as_service();
select t.on('merchant_signup'); select t.as_user(null);
select t.throws(format('select public.submit_merchant_application(%L)', replace(:'app', '78209', '10001')), 'ZIP code', 'B133: outside the area we say so');
select public.submit_merchant_application(:'app'); select t.ok(public.submit_merchant_application(:'app') = 'received', 'B133: applying twice gives the same answer');
select t.throws('select count(*) from public.merchant_applications', '42501', 'B133: visitors cannot read applications'); select t.as_service();
select t.ok((select count(*) = 1 from public.merchant_applications), 'B133: and makes one application'); select id as ap from public.merchant_applications \gset
select t.as_user(:'OPS'); select t.throws(format('select public.decide_application(%L, true, ''looks fine'')', :'ap'), 'owner/admin only', 'B133: a dispatcher cannot approve');
select t.hq(); select public.decide_application(:'ap', true, 'called them') as d \gset
select t.throws(format('select public.decide_application(%L, false, ''changed my mind'')', :'ap'), 'already decided', 'B133: once'); select t.as_service();
select t.ok(length(:'d'::jsonb->>'invitation_token') = 64 and (select verification_status = 'verified' from public.organizations where id = (:'d'::jsonb->>'organization_id')::uuid) and (select count(*) = 1 from public.organization_locations where organization_id = (:'d'::jsonb->>'organization_id')::uuid), 'B133: approved: an account, its pickup place and an invitation');

-- ---------------------------------------------------------------- B134
select t.as_user(:'DISP'); select t.throws('select public.pilot_status()', 'operations only', 'B134: merchants do not see it');
select t.as_user(:'OPS'); select t.ok((select jsonb_array_length(public.pilot_status()->'checks') = 8), 'B134: eight checks'); select t.throws('select public.decide_pilot_day(true, ''go go go'')', 'owner or delegated', 'B134: a dispatcher cannot decide');
select t.hq(); select public.decide_pilot_day(false, 'storm warning'); select t.as_service();
select t.ok((app_private.setting('intake_restriction')->>'active')::boolean, 'B134: a no-go pauses new orders');
select t.throws('select t.priced(''N1'')', 'new orders are paused', 'B134: and merchants are told'); select t.as_service();
select t.hq(); select public.decide_pilot_day(true, 'storm is over, and two couriers confirmed by phone'); select t.as_service();
select t.ok(not (app_private.setting('intake_restriction')->>'active')::boolean and (select count(*) = 2 from public.pilot_days), 'B134: a go opens them, and both decisions are kept');
select t.ok(public.pilot_sweep()->'intake' = 'null'::jsonb, 'B134: limits do nothing while they are off');
select t.hq(); select t.throws('select public.set_intake_limits(''{"max_orders_per_day":0,"max_waiting":5,"max_late":5}'', ''database test'')', 'out of range', 'B134: limits must make sense'); select public.set_intake_limits('{"max_orders_per_day":3,"max_waiting":50,"max_late":50}', 'database test'); select t.as_service();
select t.on('intake_limits'); select public.pilot_sweep()->>'intake' as n \gset
select t.ok(:'n' = 'paused' and app_private.setting('intake_restriction')->>'reason' like '%the limit is 3%', 'B134: over the limit new orders pause, with the reason');
select t.hq(); select public.set_intake_limits('{"max_orders_per_day":500,"max_waiting":50,"max_late":50}', 'database test'); select t.as_service();
select t.ok(public.pilot_sweep()->'intake' = 'null'::jsonb, 'B134: it does not open again at once');
update app_private.settings set value = value || jsonb_build_object('since', now() - interval '20 minutes') where key = 'intake_restriction';
select t.ok(public.pilot_sweep()->>'intake' = 'opened', 'B134: but by itself after a quarter of an hour');
select t.hq(); select public.decide_pilot_day(false, 'closed by hand'); select t.as_service();
update app_private.settings set value = value || jsonb_build_object('since', now() - interval '20 minutes') where key = 'intake_restriction';
select t.ok(public.pilot_sweep()->'intake' = 'null'::jsonb and (app_private.setting('intake_restriction')->>'active')::boolean, 'B134: a limit never opens what a person closed');
