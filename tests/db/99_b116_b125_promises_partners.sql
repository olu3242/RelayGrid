-- B116-B125: delivery times, late risk, shifts, safe payouts, provider matching, updates, merchant connection, weekly report.
\ir _helpers.sql
\ir _fixtures.sql
\set HQ 00000000-0000-0000-0000-0000000000f1
\set OPS 00000000-0000-0000-0000-0000000000f2
\set FIN 00000000-0000-0000-0000-0000000000f3
\set OWNER 00000000-0000-0000-0000-0000000000a1
\set DISP 00000000-0000-0000-0000-0000000000a2
\set PEARL 00000000-0000-0000-0000-0000000000b1
\set EVE 00000000-0000-0000-0000-0000000000e1
\set EZRA 00000000-0000-0000-0000-0000000000e2
\set ORG 10000000-0000-0000-0000-00000000000a
\set TERR 20000000-0000-0000-0000-000000000001
create function t.on(k text, v boolean default true) returns void language plpgsql as $$ begin perform t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}'); perform public.set_switch(k, v, 'database test'); perform t.as_service(); perform set_config('request.jwt.claims', '', false); end $$;
-- an order that is priced, as the pricing service leaves it
create function t.quoted(ref text, s timestamptz default null, e timestamptz default null) returns uuid language plpgsql as $$
declare v uuid; q uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref) || jsonb_build_object('window_start', s, 'window_end', e), 'b116-key-' || ref);
  perform t.as_service();
  insert into public.order_quotes (order_id, organization_id, price_cents, courier_pay_cents, variable_costs_cents, contribution_cents, pricing_version, compensation_version, inputs, breakdown, distance_source, economically_viable, valid_until)
    values (v, '10000000-0000-0000-0000-00000000000a', 1500, 1100, 200, 200, 'v', 'v', '{}', '{}', 'approximate', true, now() + interval '1 hour') returning id into q;
  update public.delivery_orders set status = 'quoted', quoted_price_cents = 1500, current_quote_id = q where id = v;
  return v;
end $$;
create function t.confirm(o uuid) returns void language plpgsql as $$ begin perform t.as_user('00000000-0000-0000-0000-0000000000a2'); perform public.transition_order(o, 'confirmed', null); perform t.as_service(); end $$;
grant execute on all functions in schema t to public;
select t.as_user(:'EVE'); select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.41,"home_lng":-98.49}');
select t.as_user(:'EZRA'); select public.upsert_my_courier_profile('{"vehicle_type":"suv","home_lat":29.41,"home_lng":-98.49}');
select t.as_service();
update public.courier_profiles set status = 'active', document_status = 'verified', insurance_status = 'verified', verification_source = 'synthetic', eligibility_expires_on = current_date + 300;
insert into app_private.settings values ('allow_synthetic_verification', 'true') on conflict (key) do update set value = excluded.value;
-- tomorrow at noon in San Antonio, so the clock of the test machine does not matter
select (((now() at time zone 'America/Chicago')::date + 1) + time '12:00') at time zone 'America/Chicago' as noon \gset

-- ---------------------------------------------------------------- switches
select t.ok((select bool_and(not app_private.switch_on(k)) from unnest(array['delivery_promise','late_control','merchant_api','merchant_webhooks','weekly_report']) k), 'switches: the five new ones are off after the migration');

-- ---------------------------------------------------------------- B116
insert into public.courier_availability (courier_user_id, during) values (:'EVE', tstzrange(:'noon', :'noon'::timestamptz + interval '4 hours'));
select t.confirm(t.quoted('OFF', :'noon'::timestamptz - interval '5 hours', :'noon'::timestamptz - interval '3 hours'));
select t.ok((select status = 'confirmed' from public.delivery_orders where merchant_reference = 'OFF'), 'B116: while it is off any time can be booked, as before');
select t.as_user(:'DISP'); select t.ok((select count(*) = 0 from public.free_delivery_times(5)), 'B116: and no times are suggested'); select t.as_service();
update public.delivery_orders set status = 'cancelled' where merchant_reference = 'OFF';
select t.on('delivery_promise');
-- one courier for four hours at 1.5 an hour: three deliveries in two hours, six in four
select t.confirm(t.quoted('P' || i, :'noon', :'noon'::timestamptz + interval '2 hours')) from generate_series(1, 3) i;
select t.ok((select count(*) = 3 from public.delivery_orders where status = 'confirmed'), 'B116: three deliveries fit in two hours of one courier');
select t.quoted('P4', :'noon', :'noon'::timestamptz + interval '2 hours') as p4 \gset
select t.throws(format('select t.confirm(%L)', :'p4'), 'that time is full. The next free time is', 'B116: the fourth is refused, with the next free time');
select t.as_service();
select t.ok((select status = 'quoted' from public.delivery_orders where id = :'p4'), 'B116: and it keeps its price');
select t.as_user(:'DISP');
select starts_at as fs, ends_at as fe from public.free_delivery_times(1) \gset
select t.ok(:'fs'::timestamptz > :'noon'::timestamptz and :'fe'::timestamptz <= :'noon'::timestamptz + interval '4 hours', 'B116: the suggestion is a later time in the same shift');
select t.as_user(:'PEARL'); select t.throws(format('select public.move_order_time(%L, %L, %L)', :'p4', :'fs', :'fe'), 'order not found', 'B116: another merchant cannot move it');
select t.as_user(:'DISP'); select public.move_order_time(:'p4', :'fs', :'fe'); select t.confirm(:'p4');
select t.ok((select status = 'confirmed' and quoted_price_cents = 1500 and window_end = :'fe' from public.delivery_orders where id = :'p4'), 'B116: moved there it is booked at the same price');
select t.quoted('P5') as p5 \gset
select t.confirm(:'p5');
select t.ok((select window_start >= :'noon' and window_end <= :'noon'::timestamptz + interval '4 hours' from public.delivery_orders where id = :'p5'), 'B116: an order without a time gets the first free one');
select t.confirm(t.quoted('P6'));
select t.quoted('P7', :'noon', :'noon'::timestamptz + interval '4 hours') as p7 \gset
select t.throws(format('select t.confirm(%L)', :'p7'), 'no courier time is free', 'B116: a full shift is full for a wide time too, and it says so');
select t.as_service();
update public.courier_profiles set status = 'suspended' where user_id = :'EVE';
select t.ok(app_private.courier_hours(:'noon', :'noon'::timestamptz + interval '4 hours') = 0, 'B116: the hours of a suspended courier do not count');
update public.courier_profiles set status = 'active' where user_id = :'EVE';
select t.as_user(:'OPS'); select t.throws('select public.set_promise(2, ''more orders please'')', 'owner/admin only', 'B116: a dispatcher cannot raise the number of deliveries per hour');
select t.as_claims(:'HQ', '{"aal":"aal2"}'); select t.throws('select public.set_promise(9, ''more orders please'')', 'between 0.5 and 4', 'B116: nor can an owner set an impossible one'); select public.set_promise(1.5, 'database test');
select t.as_service(); select set_config('request.jwt.claims', '', false);

-- ---------------------------------------------------------------- B117
select t.on('delivery_promise', false);
select t.quoted('RISK', now() - interval '1 hour', now() + interval '50 minutes') as risk \gset
select t.confirm(:'risk'); select t.as_user(:'DISP'); select public.transition_order(:'risk', 'ready_for_pickup', null); select t.as_service();
select public.late_risk_sweep() as n \gset
select t.ok(:'n' = '{"new": 0, "cleared": 0}' and (select count(*) = 0 from public.late_risks), 'B117: nothing is flagged while it is off');
-- a route that covers its costs with 40 cents to spare: less than the minimum margin
insert into public.routes (territory_id, status, planned_start, est_minutes, total_miles, revenue_cents, target_courier_pay_cents, variable_costs_cents, distance_source)
  values (:'TERR', 'planned', now() + interval '5 minutes', 40, 5.5, 1500, 1260, 200, 'approximate') returning id as route \gset
insert into public.route_stops (route_id, seq, order_id, kind, address, lat, lng, planned_eta) values (:'route', 1, :'risk', 'pickup', 'a', 29.4106, -98.4936, now() + interval '10 minutes'), (:'route', 2, :'risk', 'dropoff', 'b', 29.4760, -98.4651, now() + interval '40 minutes');
update public.delivery_orders set route_id = :'route', status = 'planned' where id = :'risk';
select t.ok(public.revalidate_route_economics(:'route', 1260)->>'status' <> 'approved', 'B117: off: a route under the minimum margin is held back');
select t.ok((app_private.offer_economics(:'route', :'EVE', 1260)->'reasons')::text like '%contribution%', 'B117: off: and cannot be offered');
select t.on('late_control');
select t.ok(public.revalidate_route_economics(:'route', 1260)->>'status' = 'approved' and (app_private.offer_economics(:'route', :'EVE', 1260)->'reasons')::text not like '%contribution%', 'B117: on: with an order about to be late it may go');
select t.ok(public.revalidate_route_economics(:'route', 1301)->>'status' <> 'approved', 'B117: never at a loss');
select t.ok((app_private.offer_economics(:'route', :'EVE', 300)->'reasons')::text like '%guaranteed pay%', 'B117: the courier''s pay floor is untouched');
update public.delivery_orders set window_end = now() + interval '5 hours' where id = :'risk';
select t.ok(public.revalidate_route_economics(:'route', 1260)->>'status' <> 'approved', 'B117: with time to spare the normal margin applies');
update public.delivery_orders set window_end = now() + interval '30 minutes' where id = :'risk';
update public.replan_requests set status = 'done', completed_at = now(), last_reason_at = now() - interval '1 hour';
select (public.late_risk_sweep()->>'new')::int as n \gset
select t.ok(:n = 1 and (select reason = 'no_courier' and expected_at > promised_at from public.late_risks where order_id = :'risk'), 'B117: an order that will miss its time is named before it does');
select (public.late_risk_sweep()->>'new')::int as n \gset
update public.delivery_orders set window_end = now() + interval '5 hours' where id = :'risk';
select t.ok(public.revalidate_route_economics(:'route', 1260)->>'status' = 'approved', 'B117: an order on the late list may go with the smaller margin');
update public.late_risks set cleared_at = now() - interval '2 hours'; select t.ok(public.revalidate_route_economics(:'route', 1260)->>'status' <> 'approved', 'B117: an hour after it left the list it may not');
update public.late_risks set cleared_at = null; update public.delivery_orders set window_end = now() + interval '30 minutes' where id = :'risk';
select t.ok(:n = 0 and (select count(*) = 1 from public.notifications where template = 'order.late_risk'), 'B117: and the merchant is told once');
select t.ok((select count(*) = 1 from public.replan_requests where status = 'pending' and 'late_risk' = any(reasons)), 'B117: planning is asked for');
select t.as_user(:'PEARL'); select t.ok((select count(*) = 0 from public.late_risks), 'B117: another merchant does not see it');
select t.as_user(:'DISP'); select t.ok((select count(*) = 1 from public.late_risks), 'B117: its own merchant does'); select t.as_service();
update public.delivery_orders set window_end = now() + interval '5 hours' where id = :'risk';
select t.ok((public.late_risk_sweep()->>'cleared')::int = 1, 'B117: it leaves the list when it is on time again');
-- on the way and behind: the stop due 20 minutes ago moves everything after it
update public.routes set status = 'in_progress', courier_user_id = :'EVE', courier_pay_cents = 1260 where id = :'route';
update public.delivery_orders set status = 'in_transit', window_end = now() + interval '5 minutes' where id = :'risk';
update public.route_stops set planned_eta = now() - interval '20 minutes' where route_id = :'route' and kind = 'dropoff';
select t.ok((public.late_risk_sweep()->>'new')::int = 0, 'B117: a courier due now is not called late before the time is over');
update public.delivery_orders set window_end = now() - interval '1 minute' where id = :'risk';
select public.late_risk_sweep();
select t.ok((select reason = 'running_behind' and cleared_at is null from public.late_risks where order_id = :'risk'), 'B117: a courier running behind is named as the reason');

-- ---------------------------------------------------------------- B123
select t.on('delivery_promise');
select t.as_user(:'DISP'); select t.throws('select * from public.courier_need(current_date + 1)', 'operations only', 'B123: a merchant cannot read the need');
select t.as_user(:'OPS');
select (:'noon'::timestamptz at time zone 'America/Chicago')::date as day \gset
select t.ok((select sum(booked) = 6 from public.courier_need(:'day')) and (select bool_or(needed > 0) from public.courier_need(:'day')), 'B123: what is booked shows as couriers needed');
select t.ok((select on_shift = 1 from public.courier_need(:'day') where starts_at = :'noon'), 'B123: next to who is on shift');
select t.ok(public.open_courier_shift(:'noon'::timestamptz + interval '4 hours', :'noon'::timestamptz + interval '6 hours', 1) is not null, 'B123: operations opens a shift');
select id as shift from public.courier_shifts \gset
select t.as_user(:'DISP'); select t.ok((select count(*) = 0 from public.courier_shifts), 'B123: merchants do not see shifts'); select t.throws(format('select public.claim_shift(%L)', :'shift'), 'courier profile required', 'B123: nor take one');
select t.as_user(:'EVE'); select public.claim_shift(:'shift');
select t.ok((select count(*) = 1 from public.courier_availability where courier_user_id = :'EVE' and lower(during) = :'noon'::timestamptz + interval '4 hours'), 'B123: taking it publishes those hours');
select t.throws(format('select public.claim_shift(%L)', :'shift'), 'already have', 'B123: once');
select t.as_user(:'DISP'); select t.throws('select * from public.day_shifts(current_date + 1)', 'operations only', 'B123: who works when is for operations only');
select t.as_user(:'OPS'); select t.ok((select places = 1 and cardinality(who) = 1 from public.day_shifts(:'day') where id = :'shift'), 'B123: operations sees who took it');
select t.as_user(:'EZRA'); select t.throws(format('select public.claim_shift(%L)', :'shift'), 'this shift is full', 'B123: the last place is taken once');
select t.ok((select count(*) = 0 from public.shift_claims) and public.shift_places_left(:'shift') = 0, 'B123: a courier sees that it is full, not who has it');
select t.as_service(); select t.confirm(t.quoted('SHIFT', :'noon'::timestamptz + interval '4 hours', :'noon'::timestamptz + interval '6 hours'));
select t.ok((select status = 'confirmed' from public.delivery_orders where merchant_reference = 'SHIFT'), 'B123: the new hours can be promised at once');
select t.as_user(:'EVE'); select public.release_shift(:'shift');
select t.ok((select count(*) = 0 from public.courier_availability where lower(during) = :'noon'::timestamptz + interval '4 hours') and public.shift_places_left(:'shift') = 1, 'B123: giving it back frees the place and the hours');
select t.as_user(:'EZRA'); select public.claim_shift(:'shift'); select public.clear_my_availability(availability_id) from public.shift_claims where released_at is null;
select t.ok(public.shift_places_left(:'shift') = 1, 'B123: clearing the hours another way frees it too');
select t.as_user(:'OPS'); select public.close_courier_shift(:'shift'); select t.as_user(:'EVE'); select t.throws(format('select public.claim_shift(%L)', :'shift'), 'no longer open', 'B123: a closed shift cannot be taken');
select t.as_user(:'OPS'); select t.ok(public.open_needed_shifts(:'day') > 0 and public.open_needed_shifts(:'day') = 0, 'B123: opening what is missing does it once');
select public.open_courier_shift(:'noon'::timestamptz + interval '8 hours', :'noon'::timestamptz + interval '9 hours', 1) as again \gset
select public.open_courier_shift(:'noon'::timestamptz + interval '8 hours', :'noon'::timestamptz + interval '9 hours', 2);
select t.ok(public.shift_places_left(:'again') = 3, 'B123: opening the same hours again adds places');
select public.close_courier_shift(:'again'); select public.open_courier_shift(:'noon'::timestamptz + interval '8 hours', :'noon'::timestamptz + interval '9 hours', 1);
select t.ok(public.shift_places_left(:'again') = 1, 'B123: a closed shift opens again with the new places only'); select public.close_courier_shift(:'again');
select t.as_service(); update public.courier_profiles set document_status = 'expired' where user_id = :'EVE';
select id as shift2 from public.courier_shifts where status = 'open' limit 1 \gset
select t.as_user(:'EVE'); select t.throws(format('select public.claim_shift(%L)', :'shift2'), 'documents', 'B123: a courier without valid papers cannot take one'); select t.as_service();
update public.courier_profiles set document_status = 'verified' where user_id = :'EVE';

-- ---------------------------------------------------------------- B118
select t.on('payouts_test');
insert into public.courier_payout_accounts (courier_user_id, provider, account_ref, ready) values (:'EVE', 'stripe_test', 'acct_eve', true);
insert into public.payout_instructions (courier_user_id, amount_cents, provider, status, idempotency_key, approved_at, approved_by) values (:'EVE', 1260, 'stripe_test', 'APPROVED', 'b118-key', now(), :'FIN') returning id as po \gset
select t.ok((select not asked_before and amount_cents = 1260 from public.due_test_payouts()), 'B118: a new payout was not asked for before');
select t.ok((select asked_before from public.due_test_payouts()), 'B118: asked again without an answer, it says so');
select t.as_user(:'FIN'); select t.throws('select public.due_test_payouts()', 'permission denied', 'B118: only the worker takes payouts'); 
select t.as_user(:'EVE'); select t.ok(public.my_data_export()->'payout_account'->>'reference' = 'acct_eve', 'B118: the payout account is in the courier''s own export');
select t.as_user(:'DISP'); select t.ok(public.my_data_export()->'payout_account' = 'null', 'B118: and in nobody else''s'); select t.as_service();

-- ---------------------------------------------------------------- B119
insert into app_private.settings values ('provider_recon_schedule', '{"enabled": true, "local_time": "00:00"}') on conflict (key) do update set value = excluded.value;
select t.ok((public.test_recon_due()->>'due')::boolean, 'B119: due once a day while a test-money switch is on');
select jsonb_build_array(jsonb_build_object('type', 'transfer', 'id', 'tr_1', 'target', :'po', 'amount_cents', 1260, 'reversed_cents', 0, 'created_at', now() - interval '3 hours'),
  jsonb_build_object('type', 'transfer', 'id', 'tr_2', 'target', null, 'amount_cents', 500, 'created_at', now() - interval '3 hours'),
  jsonb_build_object('type', 'charge', 'id', 'ch_1', 'payment_ref', 'pi_1', 'target', null, 'amount_cents', 900, 'refunded_cents', 0, 'created_at', now() - interval '1 minute')) as items \gset
select t.as_user(:'OPS'); select t.throws(format('select public.reconcile_test_provider(now() - interval ''2 days'', now(), %L, ''manual'')', :'items'), 'finance only', 'B119: a dispatcher cannot compare money');
select t.as_user(:'FIN');
select t.ok(public.reconcile_test_provider(now() - interval '2 days', now(), :'items', 'manual') @> '{"pulled": 3, "matched": 0, "in_flight": 1, "findings": 2}', 'B119: money they have and we do not is found; a fresh one may still be on its way');
select t.ok(public.reconcile_test_provider(now() - interval '2 days', now(), :'items', 'manual') @> '{"findings": 0}', 'B119: the same difference is reported once');
select id as f1 from public.provider_reconciliation_findings where provider_txn_id = 'tr_1' \gset
select id as f2 from public.provider_reconciliation_findings where provider_txn_id = 'tr_2' \gset
select t.ok(public.provider_finding_event(:f1) @> jsonb_build_object('kind', 'payout_paid', 'target', :'po', 'amount_cents', 1260), 'B119: finance can have the missing event rebuilt');
select t.throws(format('select public.provider_finding_event(%s)', :f2), 'cannot be recorded', 'B119: not for a payment that belongs to nothing here');
select public.provider_finding_event(:f1) as ev \gset
select t.as_user(:'OPS'); select t.throws(format('select public.provider_finding_event(%s)', :f1), 'finance only', 'B119: nobody else can');
select t.as_service();
update public.payout_instructions set status = 'SUBMITTED', provider_ref = 'tr_1' where id = :'po';
select public.receive_test_event(:'ev')->>'status' as n \gset
select t.ok(:'n' = 'applied' and (select status = 'PAID' from public.payout_instructions where id = :'po'), 'B119: and the normal receiver records it');
select public.reconcile_test_provider(now() - interval '2 days', now(), :'items', 'scheduled', public.test_recon_due()->>'run_key') as n \gset
select t.ok(:'n'::jsonb @> '{"matched": 1, "findings": 0}' and not (public.test_recon_due()->>'due')::boolean, 'B119: then it matches, and the day is done');
select t.ok((select count(*) = 1 from public.provider_reconciliation_runs where source = 'scheduled'), 'B119: one scheduled run');

-- ---------------------------------------------------------------- B120
select t.on('customer_updates');
select t.as_user(:'DISP');
select public.upsert_recurring_schedule(null, :'ORG', 'Daily flowers', t.order_payload('REC') - 'merchant_reference', array[0,1,2,3,4,5,6], '09:00', '12:00', current_date - 1, null, true) as sched \gset
select t.throws(format('select public.set_recurring_contact(%L, ''rosa@example.test'', true, false)', :'sched'), 'agreed', 'B120: updates need the recipient''s agreement');
select public.set_recurring_contact(:'sched', 'rosa@example.test', true, true);
select t.as_user(:'PEARL'); select t.throws(format('select public.set_recurring_contact(%L, null, false, false)', :'sched'), 'schedule not found', 'B120: another merchant cannot touch it');
select t.as_service();
select app_private.generate_recurring_for(s, current_date + 5) from public.recurring_schedules s where s.id = :'sched';
select t.ok((select email = 'rosa@example.test' and sms and recorded_by = :'DISP' from public.recipient_contacts c join public.delivery_orders d on d.id = c.order_id where d.recurring_schedule_id = :'sched'), 'B120: a generated order carries the updates and who recorded the agreement');
select id as rec from public.delivery_orders where recurring_schedule_id = :'sched' \gset
insert into public.outbound_messages (kind, channel, template, order_id, dedupe_key) values ('recipient_update', 'sms', 'confirmed', :'rec', 'b120-q');
select public.receive_text_reply('+1 (210) 555-0142', ' Stop. ') as n \gset
select t.ok(:'n' = 'stopped' and (select status = 'cancelled' from public.outbound_messages where dedupe_key = 'b120-q'), 'B120: STOP by text ends the texts to that number, waiting ones too');
select app_private.generate_recurring_for(s, current_date + 6) from public.recurring_schedules s where s.id = :'sched';
select t.ok((select count(*) = 1 from public.recipient_contacts c join public.delivery_orders d on d.id = c.order_id where d.recurring_schedule_id = :'sched' and c.sms) and (select count(*) = 2 from public.recipient_contacts c join public.delivery_orders d on d.id = c.order_id where d.recurring_schedule_id = :'sched'), 'B120: later orders of the schedule respect it; the email stays');
select t.ok(public.receive_text_reply('+12105550142', 'thanks!') = 'ignored' and public.receive_text_reply('+12105550142', 'START') = 'started' and public.receive_text_reply('nonsense', 'STOP') = 'ignored', 'B120: START undoes it; other words change nothing');
insert into public.outbound_messages (kind, channel, template, order_id, dedupe_key, status, provider, provider_ref) values ('recipient_update', 'sms', 'delivered', :'rec', 'b120-s', 'sent', 'twilio', 'SM1');
select t.ok(not public.receive_text_status('SM1', 'delivered', null) and public.receive_text_status('SM1', 'undelivered', '30003'), 'B120: a late refusal by the phone network is taken');
select t.ok( (select status = 'failed' and error like '%30003%' from public.outbound_messages where dedupe_key = 'b120-s'), 'B120: a text the phone network refused shows as failed');
select t.as_user(:'DISP'); select t.throws('select public.receive_text_reply(''+12105550142'', ''STOP'')', 'permission denied', 'B120: only the signed route can report a reply');
select t.as_service(); update public.recurring_schedules set template = template || '{"recipient_phone": "+12105550199"}' where id = :'sched';
select t.ok((select not updates_sms and updates_email is not null from public.recurring_schedules where id = :'sched'), 'B120: a new phone number needs a new agreement');

-- ---------------------------------------------------------------- B121
select t.as_user(:'OWNER'); select t.throws(format('select public.create_api_key(%L, ''shop'')', :'ORG'), 'not available yet', 'B121: no keys while it is off');
select t.on('merchant_api');
select t.as_user(:'DISP'); select t.throws(format('select public.create_api_key(%L, ''shop'')', :'ORG'), 'owner or admin', 'B121: only an owner or admin makes a key');
select t.as_user(:'OWNER'); select public.create_api_key(:'ORG', 'Web shop') as key \gset
select id as kid, hint from public.list_api_keys(:'ORG') \gset
select t.ok(:'key' ~ '^rgk_[0-9a-f]{48}$' and right(:'key', 4) = :'hint', 'B121: the key is long and random; later only its end is shown');
select t.throws('select * from app_private.api_keys', 'permission denied', 'B121: the stored hash is not readable');
select t.as_user(:'PEARL'); select t.ok((select count(*) = 0 from public.list_api_keys(:'ORG')), 'B121: another merchant sees none'); select t.throws(format('select public.revoke_api_key(%L)', :'kid'), 'key not found', 'B121: nor turns it off');
select t.as_service(); select encode(extensions.digest(:'key', 'sha256'), 'hex') as h \gset
select t.ok(public.use_api_key(:'h') @> jsonb_build_object('organization', :'ORG', 'user', :'OWNER') and public.use_api_key(encode(extensions.digest('rgk_x', 'sha256'), 'hex')) is null, 'B121: the key stands for its maker in that merchant; a wrong one for nobody');
select t.ok((select count(*) = 0 from public.audit_events where (coalesce(after_data::text, '') || coalesce(before_data::text, '')) like '%' || :'key' || '%'), 'B121: the key is not in the audit trail');
update public.profiles set account_status = 'suspended' where id = :'OWNER'; select t.ok(public.use_api_key(:'h') is null, 'B121: it stops when that person''s account is suspended');
update public.profiles set account_status = 'active' where id = :'OWNER';
select t.on('merchant_api', false); select t.ok(public.use_api_key(:'h') is null, 'B121: and when the switch is off'); select t.on('merchant_api');
select t.as_user(:'OWNER'); select public.revoke_api_key(:'kid'); select t.as_service(); select t.ok(public.use_api_key(:'h') is null, 'B121: and once it is turned off');

-- ---------------------------------------------------------------- B122
select t.as_user(:'OWNER'); select t.throws(format('select public.set_merchant_webhook(%L, ''https://shop.test/x'')', :'ORG'), 'not available yet', 'B122: no connection while it is off');
select t.on('merchant_webhooks');
select t.as_user(:'DISP'); select t.throws(format('select public.set_merchant_webhook(%L, ''https://shop.test/x'')', :'ORG'), 'owner or admin', 'B122: only an owner or admin connects');
select t.as_user(:'OWNER'); select public.set_merchant_webhook(:'ORG', 'https://shop.test/x') as hook \gset
select t.as_service();
select t.ok((select jsonb_array_length(c) = 1 and c->0->>'event' = 'ping' and c->0->'data' = 'null' from (select public.claim_webhooks() c) x), 'B122: the first thing sent is a test');
select t.ok((select public.finish_webhook(id, true, 200, null) = 'delivered' from public.webhook_deliveries where event = 'ping'), 'B122: and its answer is kept');
select t.quoted('HOOK', :'noon'::timestamptz + interval '1 day', :'noon'::timestamptz + interval '27 hours') as ho \gset
select t.on('delivery_promise', false); select t.confirm(:'ho'); select t.as_user(:'DISP'); select public.transition_order(:'ho', 'ready_for_pickup', null); select t.as_service();
select t.ok((select array_agg(order_status order by order_event_id) = '{confirmed,ready_for_pickup}' from public.webhook_deliveries where order_id = :'ho'), 'B122: each status the merchant cares about is queued');
select t.ok((select jsonb_array_length(c) = 1 and c->0->'data'->>'status' = 'confirmed' and c->0->'data'->>'reference' = 'HOOK' and c::text !~ 'pay|contribution|recipient' from (select public.claim_webhooks() c) x), 'B122: one at a time and in order, without money or people in it');
select t.ok((select public.finish_webhook(id, false, 500, 'it answered 500') = 'queued' from public.webhook_deliveries where order_id = :'ho' and order_status = 'confirmed') and public.claim_webhooks() = '[]', 'B122: a failed one is tried later and the next waits for it');
update public.webhook_deliveries set attempts = 7, next_attempt_at = now() where order_id = :'ho' and order_status = 'confirmed';
select public.claim_webhooks() is not null;
select public.finish_webhook(id, false, null, 'it did not answer') as n from public.webhook_deliveries where order_id = :'ho' and order_status = 'confirmed' \gset
select t.ok(:'n' = 'failed' and (select status = 'paused' from public.merchant_webhooks where id = :'hook') and public.claim_webhooks() = '[]', 'B122: after the eighth the connection pauses; later updates wait');
select t.ok((select count(*) = 1 from public.notifications where template = 'webhook.paused' and recipient_user_id = :'OWNER'), 'B122: and the merchant is told');
select t.as_user(:'PEARL'); select t.ok((select count(*) = 0 from public.merchant_webhooks) and (select count(*) = 0 from public.webhook_deliveries), 'B122: another merchant sees nothing of it'); select t.throws(format('select public.rotate_webhook_secret(%L)', :'hook'), 'not found', 'B122: nor changes the secret');
select t.as_user(:'OWNER'); select t.ok(public.resume_merchant_webhook(:'hook') = 1 and public.rotate_webhook_secret(:'hook') = 2, 'B122: one press sends what was missed'); select t.as_service();
select t.ok((select c->0->'data'->>'status' = 'confirmed' and (c->0->>'secret_version')::int = 2 from (select public.claim_webhooks() c) x), 'B122: from where it stopped');
select t.as_user(:'OWNER'); select public.set_merchant_webhook(:'ORG', null); select t.as_service(); select t.ok(public.claim_webhooks() = '[]' and (select count(*) = 0 from public.webhook_deliveries where status = 'queued'), 'B122: removed, nothing more is sent');

-- ---------------------------------------------------------------- B124
select t.as_user(:'OPS'); select t.throws('select public.week_report(current_date)', 'owner, admin or finance only', 'B124: a dispatcher does not see the margin');
select t.as_user(:'DISP'); select t.ok((select count(*) = 0 from public.weekly_reports), 'B124: nor does a merchant');
select t.as_user(:'HQ'); select t.ok(public.week_report(current_date) @> '{"final": false, "targets": {"on_time_pct": 95}}' and public.week_report(current_date)->'numbers'->'on_time_pct' = 'null', 'B124: a week without deliveries shows no percentage instead of 100');
select t.as_service();
select date_trunc('week', now() at time zone 'America/Chicago')::date as monday \gset
select t.ok(public.run_weekly_report((:'monday'::date + time '06:59') at time zone 'America/Chicago') is null, 'B124: not before Monday 07:00');
select t.ok(public.run_weekly_report((:'monday'::date + time '07:00') at time zone 'America/Chicago') = :'monday'::date - 7 and public.run_weekly_report((:'monday'::date + time '09:00') at time zone 'America/Chicago') is null, 'B124: then once');
select t.ok((select count(*) = 0 from public.outbound_messages where kind = 'report'), 'B124: no email while that switch is off');
insert into app_private.settings values ('alert_contact', '{"email": "owner@example.test"}') on conflict (key) do update set value = excluded.value;
select t.on('weekly_report'); select public.run_weekly_report((:'monday'::date + 7 + time '08:00') at time zone 'America/Chicago');
update public.outbound_messages set status = 'cancelled' where kind <> 'report' and status = 'queued';
select t.ok((select c->0->>'kind' = 'report' and c->0->>'to' = 'owner@example.test' and c->0->>'alert' like 'Week of%' from (select public.claim_outbound(20) c) x), 'B124: on: the week goes to the on-call contact');
