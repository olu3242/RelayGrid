-- Working hours that start and end with a button; delivery zones that open one at a time, with their own hours, distance and daily limit.
\ir _helpers.sql
\ir _fixtures.sql
\set EVE 00000000-0000-0000-0000-0000000000e1
\set EZRA 00000000-0000-0000-0000-0000000000e2
\set OPS 00000000-0000-0000-0000-0000000000f2
\set DISP 00000000-0000-0000-0000-0000000000a2
create function t.hq() returns void language sql as $$ select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}') $$;
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';
insert into public.courier_profiles (user_id, organization_id, status, home_lat, home_lng, document_status, insurance_status, verification_source, eligibility_expires_on) values
 (:'EVE', '10000000-0000-0000-0000-0000000000f0', 'active', 29.41, -98.49, 'verified', 'verified', 'synthetic', current_date + 90),
 (:'EZRA', '10000000-0000-0000-0000-00000000000f', 'active', 29.41, -98.49, 'pending', 'verified', 'synthetic', current_date + 90);

-- ---------------------------------------------------------------- start
select t.as_user(:'EVE');
select t.throws($$select public.start_work('courier', now() + interval '5 minutes')$$, 'between 15 minutes and 14 hours', 'an end in five minutes is refused');
select t.throws($$select public.start_work('courier', now() + interval '15 hours')$$, 'between 15 minutes and 14 hours', 'more than 14 hours is refused');
select t.throws($$select public.start_work('dispatch', now() + interval '4 hours')$$, '42501', 'a courier cannot go on dispatch');
select public.start_work('courier', now() + interval '4 hours');
select t.ok((select count(*) = 1 from public.work_sessions where user_id = :'EVE' and ended_at is null), 'start opens one turn');
select t.ok((select count(*) = 1 from public.courier_availability where courier_user_id = :'EVE' and during @> now() and upper(during) = date_trunc('minute', now() + interval '4 hours')), 'and publishes the hours dispatch reads');
select public.start_work('courier', now() + interval '6 hours');
select t.ok((select count(*) = 1 and min(planned_end) = date_trunc('minute', now() + interval '6 hours') from public.work_sessions where user_id = :'EVE'), 'pressing again changes the end, it does not start a second turn');
select t.ok((select count(*) = 1 from public.courier_availability where courier_user_id = :'EVE'), 'and keeps one window of hours');
select t.as_user(:'EZRA');
select t.throws($$select public.start_work('courier', now() + interval '4 hours')$$, 'documents pending', 'a courier who may not drive yet cannot start, and reads why');
select t.ok((select count(*) = 0 from public.work_sessions), 'a courier sees only their own turns');
select t.throws($$select public.work_board()$$, '42501', 'who is working is for operations');
select t.throws($$insert into public.work_sessions (user_id, kind, planned_end) values (auth.uid(), 'courier', now() + interval '1 hour')$$, '42501', 'nobody writes a turn directly');
select t.as_user(:'DISP');
select t.throws($$select public.start_work('dispatch', now() + interval '4 hours')$$, '42501', 'a shop''s dispatcher is not our dispatch');
select t.throws($$select public.end_courier_work('00000000-0000-0000-0000-0000000000e1', 'not mine to end')$$, '42501', 'nor may they end a courier''s hours');
select t.as_service();
select t.ok((select count(*) = 1 from public.replan_requests where status = 'pending' and 'courier_available' = any(reasons)), 'dispatch is asked to plan again once, for the open area only');
select t.ok((select count(*) = 1 from public.dispatch_courier_states() where user_id = :'EVE'), 'the planner counts the courier as free');

-- ---------------------------------------------------------------- the board
select t.as_user(:'OPS');
select public.start_work('dispatch', now() + interval '8 hours');
select t.ok((select b->'couriers'->0->>'state' = 'working' and jsonb_array_length(b->'couriers') = 1 and jsonb_array_length(b->'dispatch') = 1 from public.work_board() b), 'operations see who is working and who is on dispatch');
select public.start_work('dispatch', now() + interval '2 hours');
select t.ok((select planned_end = date_trunc('minute', now() + interval '2 hours') from public.work_sessions where kind = 'dispatch'), 'dispatch can shorten its own hours');

-- ---------------------------------------------------------------- end, with an offer still open and a route accepted
select t.as_service();
update public.courier_availability set during = tstzrange(now() - interval '1 hour', upper(during)); update public.work_sessions set started_at = now() - interval '1 hour';
create temp table ids (k text primary key, v uuid); grant all on ids to public;
insert into public.routes (id, territory_id, status, planned_start, est_minutes, total_miles, distance_source, revenue_cents, target_courier_pay_cents, plan, courier_user_id)
 values ('40000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'assigned', now(), 30, 4, 'approximate', 3000, 1300, '{}', :'EVE'),
        ('40000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', 'offered', now(), 30, 4, 'approximate', 3000, 1300, '{}', null);
set session_replication_role = replica;                         -- the economics of an offer are other tests' subject
insert into public.route_offers (route_id, courier_user_id, guaranteed_pay_cents, economics, disclosure, expires_at) values ('40000000-0000-0000-0000-000000000002', :'EVE', 1300, '{}', '{}', now() + interval '10 minutes');
set session_replication_role = origin;
select t.as_user(:'EVE');
select public.set_my_availability(now() + interval '1 day', now() + interval '1 day 3 hours');
select t.ok((select r->>'routes_left' = '1' and r->>'dispatchers_left' = '1' from public.end_work('courier') r), 'ending says which routes are still to finish');
select t.ok((select ended_at is not null and ended_by = :'EVE' from public.work_sessions where user_id = :'EVE'), 'the turn has an end and who ended it');
select t.ok((select count(*) = 0 from public.courier_availability where courier_user_id = :'EVE' and during @> now()), 'no hours are published from now on');
select t.ok((select count(*) = 1 from public.courier_availability where courier_user_id = :'EVE' and lower(during) > now()), 'hours planned for another day stay');
select t.throws($$select public.end_work('courier')$$, 'already over', 'ending twice is refused');
select t.as_service();
select t.ok((select status = 'expired' from public.route_offers where route_id = '40000000-0000-0000-0000-000000000002'), 'the offer they did not answer is gone');
select t.ok((select status = 'planned' from public.routes where id = '40000000-0000-0000-0000-000000000002'), 'and its route waits for another courier');
select t.ok((select status = 'assigned' and courier_user_id = :'EVE' from public.routes where id = '40000000-0000-0000-0000-000000000001'), 'the route they accepted stays theirs');
select t.as_user(:'OPS');
select t.ok((select b->'couriers'->0->>'state' = 'finishing' from public.work_board() b), 'operations see that they are off but finishing a route');

-- ---------------------------------------------------------------- published hours, a taken shift, and a turn nobody ended
select t.as_service(); update public.routes set status = 'completed' where id = '40000000-0000-0000-0000-000000000001'; delete from public.courier_availability; delete from public.work_sessions;
select t.as_user(:'OPS');
insert into ids select 'shift', public.open_courier_shift(now() + interval '1 hour', now() + interval '4 hours', 1);
select t.as_user(:'EVE');
select public.claim_shift((select v from ids where k = 'shift'));
select t.ok((select public.start_work('courier', now() + interval '2 hours') = (select upper(during) from public.courier_availability)), 'starting before a shift they took joins both, and the promised end stays');
select t.ok((select count(*) = 1 from public.shift_claims where released_at is null), 'the shift stays theirs');
select t.as_service(); update public.courier_availability set during = tstzrange(now() - interval '1 hour', upper(during)); update public.work_sessions set started_at = now() - interval '1 hour';
select t.as_user(:'OPS');
select t.throws($$select public.end_courier_work('00000000-0000-0000-0000-0000000000e1', 'x')$$, 'the courier sees it', 'dispatch must say why it ends somebody''s hours');
select public.end_courier_work(:'EVE', 'no answer for an hour');
select t.ok((select end_note = 'no answer for an hour' and ended_by = :'OPS' from public.work_sessions where user_id = :'EVE'), 'the reason and who did it are kept');
select t.as_service();
select t.ok((select count(*) = 1 from public.audit_events where action = 'work.ended' and after_data->>'note' = 'no answer for an hour'), 'and audited');
delete from public.courier_availability; delete from public.work_sessions;
insert into public.work_sessions (user_id, kind, started_at, planned_end) values (:'EVE', 'courier', now() - interval '5 hours', now() - interval '1 hour');
select t.as_user(:'OPS');
select t.ok((select jsonb_array_length(b->'couriers') = 0 and jsonb_array_length(b->'ended') = 1 from public.work_board() b), 'a turn past its end is over although nobody pressed end');
select t.as_user(:'EVE');
select public.start_work('courier', now() + interval '3 hours');
select t.ok((select count(*) = 2 and count(*) filter (where ended_at = planned_end) = 1 from public.work_sessions), 'the next start closes it at its planned end and opens a new turn');
select t.as_service(); update public.courier_availability set during = tstzrange(now() - interval '1 hour', now());
select t.ok((select count(*) = 0 from public.work_sessions where ended_at is null), 'hours cut short by a rescue end the turn too');

-- ---------------------------------------------------------------- zones: the proposed ones are plans
select t.ok((select count(*) = 0 from public.territories where status = 'draft'), 'the migration alone adds no zone');
select t.hq(); select public.add_proposed_zones();
select t.throws($$select public.add_proposed_zones()$$, 'already here', 'the proposed zones are added once'); select t.as_service();
select t.ok((select count(*) = 4 from public.territories where status = 'draft') and (select count(*) = 4 from public.zone_plans), 'four zones are proposed and none is open');
set role anon;
select t.ok((select not serviceable from public.check_service_availability('78229')), 'a planned zone takes nobody''s order');
select t.ok((select count(*) = 1 from public.list_service_coverage()), 'and is not shown outside');
reset role;
select t.as_user(:'DISP');
select t.throws($$select public.zone_board()$$, '42501', 'the zones are for operations');
select t.ok((select count(*) = 0 from public.zone_plans), 'a shop cannot read the plans');
select t.as_service(); insert into ids select 'med', id from public.territories where name = 'Medical Center'; insert into ids select 'pearl', id from public.territories where name = 'Downtown / Pearl';
select t.as_user(:'OPS');
select t.ok((select jsonb_array_length(public.zone_board()) = 5), 'dispatch sees every zone');
select t.throws($$select public.record_zone_quote((select v from ids where k = 'med'), 'OneRail', 900, 40, current_date + 30, null)$$, '42501', 'but does not enter prices');
select t.hq();
select t.throws($$select public.open_zone((select v from ids where k = 'med'), 'start here', true)$$, '0 of 3 anchor merchants', 'opening without merchants or a partner price needs a written reason');
select t.throws($$select public.open_zone((select v from ids where k = 'pearl'), 'the founder wants both of these open', false)$$, '78205 (San Antonio Central)', 'two open zones cannot serve one ZIP code');
select t.throws($$select public.record_zone_quote((select v from ids where k = 'med'), 'OneRail', 900, 40, current_date - 2, null)$$, 'a date that is not over', 'an expired price is refused');
select public.record_zone_quote((select v from ids where k = 'med'), 'OneRail', 900, 40, current_date + 30, 'by phone');
select t.as_service();
insert into public.merchant_prospects (business_name, postal_code, est_daily_orders) select 'Anchor ' || n, '78229', 10 from generate_series(1, 3) n;
set session_replication_role = replica; update public.merchant_prospects set pipeline_stage = 'PILOT_COMMITTED'; set session_replication_role = origin;
select t.hq();
select t.ok((select z->>'anchors' = '3' and z->>'promised_per_day' = '30' and z->'quote'->>'provider' = 'OneRail' from jsonb_array_elements(public.zone_board()) z where z->>'name' = 'Medical Center'), 'the board counts committed merchants in the zone''s ZIP codes and shows the price');
select t.ok((select public.open_zone((select v from ids where k = 'med'), 'start here', true) = array['San Antonio Central']), 'with both in place the owner opens it, and the other zone pauses');
set role anon;
select t.ok((select serviceable from public.check_service_availability('78240')) and (select not serviceable from public.check_service_availability('78209')), 'now the new ZIP codes can order and the old ones cannot');
reset role;
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.open_zone((select v from ids where k = 'med'), 'start here', true)$$, 'already open', 'an open zone is not opened twice');

-- ---------------------------------------------------------------- a zone's own limits
reset role;
create function t.med(ref text, hour_from int, hour_to int, lng numeric default -98.60) returns uuid language plpgsql as $$
declare d date := (now() at time zone 'America/Chicago')::date + 1;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  return public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref) || jsonb_build_object('pickup_postal_code', '78229', 'dropoff_postal_code', '78240', 'pickup_lat', 29.508, 'pickup_lng', -98.577, 'dropoff_lat', 29.52, 'dropoff_lng', lng,
    'window_start', (d + make_time(hour_from, 0, 0)) at time zone 'America/Chicago', 'window_end', (d + make_time(hour_to, 0, 0)) at time zone 'America/Chicago'), 'zone-' || ref);
end $$;
select t.throws($$select t.med('Z-EARLY', 8, 10)$$, 'from 10:00 AM to 3:00 PM', 'a time before the zone opens is refused in words');
select t.throws($$select t.med('Z-LATE', 14, 16)$$, 'from 10:00 AM to 3:00 PM', 'so is one that ends after it closes');
select t.throws($$select t.med('Z-FAR', 11, 13, -98.70)$$, 'we go up to 5', 'so is a delivery that is too far');
insert into ids select 'one', t.med('Z-1', 11, 13); insert into ids select 'two', t.med('Z-2', 13, 15);
select t.ok((select count(*) = 2 from public.delivery_orders where merchant_reference in ('Z-1','Z-2')), 'orders inside the limits are taken');
select t.as_service();
select t.throws($$update public.delivery_orders set window_start = window_start - interval '4 hours', window_end = window_end - interval '4 hours' where id = (select v from ids where k = 'one')$$, 'from 10:00 AM to 3:00 PM', 'moving one outside the hours is refused');
select t.as_service();
update public.zone_plans set max_orders_per_day = 1 where territory_id = (select v from ids where k = 'med');
update public.delivery_orders set status = 'quoted' where id in (select v from ids where k in ('one','two')); update public.delivery_orders set status = 'confirmed' where id = (select v from ids where k = 'one');
select t.throws($$update public.delivery_orders set status = 'confirmed' where id = (select v from ids where k = 'two')$$, 'is full on that day', 'the day''s limit holds when an order is booked');
update public.delivery_orders set status = 'ready_for_pickup' where id = (select v from ids where k = 'one');
select t.ok((select status = 'ready_for_pickup' from public.delivery_orders where id = (select v from ids where k = 'one')), 'a booked order goes on, whatever the limits say');
select t.ok(app_private.in_zone_hours(((now() at time zone 'America/Chicago')::date + 1 + time '11:00') at time zone 'America/Chicago', ((now() at time zone 'America/Chicago')::date + 1 + time '13:00') at time zone 'America/Chicago')
  and not app_private.in_zone_hours(((now() at time zone 'America/Chicago')::date + 1 + time '15:00') at time zone 'America/Chicago', ((now() at time zone 'America/Chicago')::date + 1 + time '17:00') at time zone 'America/Chicago'), 'times offered to choose from are inside the open zone''s hours');

-- ---------------------------------------------------------------- pause and change
select t.hq();
select public.pause_zone((select v from ids where k = 'med'), 'the day is over');
select t.as_service();
delete from public.replan_requests; select app_private.ask_replan('courier_available');
select t.ok((select count(*) = 1 from public.replan_requests where territory_id = (select v from ids where k = 'med')), 'a paused zone''s booked order is still planned when a courier is free');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select t.med('Z-3', 11, 13)$$, 'outside the service area', 'and it takes no new ones');
select t.hq();
select t.ok(public.save_zone(null, '{"name":"Helotes","zips":"78023 78254","opens":"10:00","closes":"15:00","phase":4,"max_miles":4,"max_orders_per_day":20,"goal_orders_per_day":10,"anchors_needed":2,"prospects_goal":10,"contribution_cents":500,"overhead_cents":2500}') is not null, 'head office adds a zone of its own');
select t.throws($$select public.save_zone(null, '{"name":"Helotes","zips":"78023","opens":"10:00","closes":"15:00"}')$$, 'another zone has this name', 'two zones cannot share a name');
select t.throws($$select public.save_zone(null, '{"name":"Nowhere","zips":"7802","opens":"10:00","closes":"15:00"}')$$, 'five-digit ZIP', 'a ZIP code has five digits');
select t.throws($$select public.save_zone(null, '{"name":"Nowhere","zips":"78023","opens":"15:00","closes":"10:00"}')$$, 'close after it opens', 'a zone closes after it opens');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal1"}');
select t.throws($$select public.pause_zone('20000000-0000-0000-0000-000000000001', 'without a second factor')$$, 'multi-factor', 'changing zones needs the second factor');
