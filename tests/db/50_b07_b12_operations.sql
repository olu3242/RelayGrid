-- B07-B12 integrated operations: capacity, routing, dispatch economics & races, custody, exceptions, ledger.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

-- order helper: merchant creates, service quotes, merchant confirms + readies
create function t.ready_order(ref text, extra jsonb default '{}') returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref) || extra, 'idem-' || ref);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.plan(o uuid, start_in interval default '1 hour') returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'declared_miles', 6.3,
    'plan', '{"explanation":"single order"}'::jsonb,
    'stops', jsonb_build_array(jsonb_build_object('order_id', o, 'kind', 'pickup'), jsonb_build_object('order_id', o, 'kind', 'dropoff'))))
$$;

-- B07 courier onboarding & eligibility
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}');
select t.ok('documents unverified' = any(public.my_courier_eligibility()), 'new courier ineligible until verified');
select t.throws($$select public.set_courier_verification('00000000-0000-0000-0000-0000000000e1','verified','verified','2027-12-31','synthetic')$$,
                'platform admins only', 'courier cannot self-verify');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"suv","home_lat":29.4120,"home_lng":-98.4940}');
select t.ok((select organization_id from public.courier_profiles)='10000000-0000-0000-0000-00000000000f', 'fleet courier profile bound to fleet partner');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification(u, 'verified','verified','2027-12-31','synthetic') from unnest(array[
  '00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select public.set_courier_status(u, 'active', 'onboarding complete') from unnest(array[
  '00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select t.as_user('00000000-0000-0000-0000-0000000000dd');
select t.ok((select count(*) from public.courier_profiles)=1, 'fleet owner sees only own fleet couriers');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(cardinality(public.my_courier_eligibility())=0, 'verified active courier eligible (synthetic allowed locally)');
select public.set_my_availability(now(), now() + interval '8 hours');
select t.throws($$select public.set_my_availability(now() + interval '1 hour', now() + interval '2 hours')$$, 'overlaps', 'availability windows cannot overlap');

-- B08 routing
insert into ids values ('o1', t.ready_order('R-1', '{"proof_policy":{"photo":true,"pin":true}}'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select t.plan(%L)$$, t.id('o1')), '42501', 'clients cannot record route plans');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.create_route_plan(jsonb_build_object('planned_start', now(), 'est_minutes', 30, 'target_courier_pay_cents', 1,
  'stops', jsonb_build_array(jsonb_build_object('order_id', %L::uuid, 'kind', 'dropoff'), jsonb_build_object('order_id', %L::uuid, 'kind', 'pickup'))))$$,
  t.id('o1'), t.id('o1')), 'precedence violated', 'pickup-before-dropoff precedence enforced');
insert into ids values ('r1', t.plan(t.id('o1')));
select t.ok((select total_miles between 5.5 and 7.5 and distance_source='approximate' from public.routes where id=t.id('r1')),
            'route miles recomputed in DB (haversine x detour, labelled approximate)');
select t.ok((select status from public.delivery_orders where id=t.id('o1'))='planned', 'planned order linked to route');

-- B06/B09 G06: $2 offer for ~5 miles rejected by courier floors
select t.ok((select (e->>'ok')::boolean = false and jsonb_array_length(e->'reasons') >= 3
  from public.preview_offer_economics(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 200) e), 'G06: $2 offer fails multiple floors');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 200)$$, t.id('r1')),
  'guaranteed pay 200 below minimum 700', 'G06: $2 offer blocked from dispatch');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 1200)$$, t.id('r1')),
  'estimated net', 'offer below net hourly floor blocked');
insert into ids values ('off1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
insert into ids values ('off2', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e2', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e2')));
select t.ok((select disclosure ?& array['guaranteed_pay_cents','total_miles','pickup_miles','stops','est_minutes','est_gross_hourly_cents',
  'pickup_zones','dropoff_zones','package_requirements','max_expected_wait_minutes'] and simulated from public.route_offers where id=t.id('off1')),
  'offer discloses pay, distance, stops, duration, zones, requirements, waiting, hourly');
update app_private.settings set value = '"live"' where key = 'dispatch_mode';
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 1300)$$, t.id('r1')), 'live dispatch is disabled', 'live dispatch disabled');
update app_private.settings set value = '"simulation"' where key = 'dispatch_mode';
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) from public.route_offers)=1 and (select count(*) from public.delivery_orders)=0, 'courier sees own offer but no order PII before acceptance');
-- Dispatch candidate feed (RELAY ranking input): ops only, eligibility from the same DB function as enforcement
select t.throws(format($$select * from public.courier_candidates(%L)$$, t.id('r1')), 'operations only', 'courier cannot read the dispatch candidate feed');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select * from public.courier_candidates(%L)$$, t.id('r1')), 'operations only', 'merchant cannot read the dispatch candidate feed');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) from public.courier_candidates(t.id('r1'))) >= 2, 'ops dispatcher reads candidate feed');
select t.ok((select cardinality(ineligibility) = 0 from public.courier_candidates(t.id('r1')) where user_id='00000000-0000-0000-0000-0000000000e1'),
            'verified courier shows no hard ineligibility in feed');
select t.ok(not exists (select 1 from information_schema.routine_privileges where routine_name='courier_candidates' and grantee='anon'), 'anon cannot execute candidate feed');

-- G12: duplicate acceptance race (two couriers, two sessions)
reset role;
select dblink_connect('s1', format('host=%s port=%s dbname=%s user=postgres', split_part(current_setting('unix_socket_directories'),',',1), current_setting('port'), current_database()));
select dblink_connect('s2', format('host=%s port=%s dbname=%s user=postgres', split_part(current_setting('unix_socket_directories'),',',1), current_setting('port'), current_database()));
select dblink_exec('s1', $$set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e1'$$);
select dblink_exec('s2', $$set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000e2'$$);
select dblink_exec('s1', 'set role authenticated'); select dblink_exec('s2', 'set role authenticated');
select dblink_exec('s1', 'begin');
select * from dblink('s1', format('select public.accept_offer(%L)::text', t.id('off1'))) as r(x text);
select dblink_send_query('s2', format('select public.accept_offer(%L)::text', t.id('off2')));
select pg_sleep(0.3);
select t.ok(dblink_is_busy('s2') = 1, 'G12: competing acceptance blocks on route lock');
select dblink_exec('s1', 'commit');
select * from dblink_get_result('s2', false) as r(x text);
select t.ok(dblink_error_message('s2') like '%offer is withdrawn%', 'G12: second acceptance rejected (offer withdrawn)');
select * from dblink_get_result('s2', false) as r(x text);
select dblink_disconnect('s1'); select dblink_disconnect('s2');
select t.ok((select count(*) from public.route_offers where route_id=t.id('r1') and status='accepted')=1
  and (select courier_user_id from public.routes where id=t.id('r1'))='00000000-0000-0000-0000-0000000000e1', 'G12: exactly one courier assigned');
select t.ok((select status from public.delivery_orders where id=t.id('o1'))='assigned', 'order assigned');

-- G08: courier cancellation -> auto exception -> reassignment
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) from public.delivery_orders)=1, 'assigned courier sees order');
select public.courier_release_route(t.id('r1'), 'flat tire before start');
select t.ok((select count(*) from public.delivery_orders)=0, 'released courier loses order access');
select t.as_service();
select t.ok((select status from public.routes where id=t.id('r1'))='planned' and not exists (select 1 from public.capacity_reservations),
  'G08: route back to planning, capacity released');
select t.ok(exists (select 1 from public.exceptions where order_id=t.id('o1') and kind='courier_cancellation' and severity='sev2' and status='open'),
  'G08: courier cancellation opened sev2 exception automatically');
insert into ids values ('off3', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off3'));
-- capacity: overlapping second route for same courier
insert into ids values ('o2', t.ready_order('R-2', '{"window_start":"2026-01-01T15:00:00Z","window_end":"2026-01-01T16:00:00Z"}'));
insert into ids values ('r2', t.plan(t.id('o2')));
insert into ids values ('off4', public.create_route_offer(t.id('r2'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r2'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws(format($$select public.accept_offer(%L)$$, t.id('off4')), 'already committed', 'courier cannot hold overlapping assignments');
-- G07: rejection is free
select public.reject_offer(t.id('off4'), 'too close to my other route');
select t.as_service();
select t.ok((select status from public.routes where id=t.id('r2'))='planned', 'G07: rejected offer returns route to planning');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(cardinality(public.my_courier_eligibility())=0, 'G07: rejecting carries no eligibility penalty');

-- B10 custody & G09 merchant not ready
select public.transition_order(t.id('o1'), 'arrived_pickup');
select t.as_service(); select t.ok((select status from public.routes where id=t.id('r1'))='in_progress', 'route in progress on first arrival');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('o1'), 'on_hold', 'merchant not ready, bouquet unfinished');
select t.as_service();
select t.ok(exists (select 1 from public.exceptions where order_id=t.id('o1') and kind='merchant_not_ready'), 'G09: merchant-not-ready exception opened');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('o1'), 'arrived_pickup');
select t.throws(format($$select public.transition_order(%L, 'picked_up')$$, t.id('o1')), 'missing pickup evidence', 'pickup requires scan or photo');
insert into ids values ('ev1', public.record_custody_event(t.id('o1'), 'pickup_scan', 'device-evt-0001', null, null, '{"barcode":"R-1"}', 29.4106, -98.4936, now() - interval '2 minutes'));
select t.ok(public.record_custody_event(t.id('o1'), 'pickup_scan', 'device-evt-0001', null, null, '{}', null, null, now()) = t.id('ev1'),
  'G17: offline replay of same client event is idempotent');
select t.throws(format($$select public.record_custody_event(%L, 'delivery_photo', 'device-evt-0002', repeat('a',64), 'evidence/other/path/x.jpg', '{}', null, null, now())$$, t.id('o1')),
  'scoped to the order', 'evidence storage path must be scoped to org/order');
select t.throws(format($$select public.record_custody_event(%L, 'location_ping', 'device-evt-0003', null, null, '{}', null, null, now() - interval '4 days')$$, t.id('o1')),
  'offline window', 'stale offline capture rejected');
select public.transition_order(t.id('o1'), 'picked_up');
select public.transition_order(t.id('o1'), 'in_transit');
select public.transition_order(t.id('o1'), 'arrived_dropoff');
select t.throws(format($$select public.transition_order(%L, 'delivered')$$, t.id('o1')), 'missing delivery photo, recipient PIN', 'delivery requires configured evidence');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids select 'pin', null; create temp table pin (v text); grant all on pin to public;
insert into pin select public.issue_delivery_pin(t.id('o1'));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok(not public.verify_delivery_pin(t.id('o1'), case when (select v from pin)='0000' then '1111' else '0000' end, 'device-evt-0004'), 'wrong PIN rejected');
select t.ok(public.verify_delivery_pin(t.id('o1'), (select v from pin), 'device-evt-0005'), 'correct PIN verified');
select public.record_custody_event(t.id('o1'), 'delivery_photo', 'device-evt-0006', encode(sha256('photo-bytes'),'hex'),
  format('evidence/%s/%s/delivery.jpg', '10000000-0000-0000-0000-00000000000a', t.id('o1')), '{}', 29.476, -98.4651, now());
select t.as_service(); update app_private.delivery_pins set attempts = 4;
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.verify_delivery_pin(t.id('o1'), case when (select v from pin)='0000' then '1111' else '0000' end, 'device-evt-0007');
select t.throws(format($$select public.verify_delivery_pin(%L, %L, 'device-evt-0008')$$, t.id('o1'), (select v from pin)), 'PIN locked', 'PIN locks after 5 failed attempts');
select public.transition_order(t.id('o1'), 'delivered');
select t.as_service();
select t.ok((select status from public.routes where id=t.id('r1'))='completed', 'route completes when all orders terminal');
select t.throws($$update public.custody_events set payload='{}'$$, 'append-only', 'custody evidence is immutable');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) from public.custody_events)=0, 'other tenant cannot read evidence');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) from public.custody_events where order_id=t.id('o1'))=3, 'merchant reads proof of delivery (scan, PIN, photo)');

-- B11 recovery bounds & late detection
select t.as_user('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('x1', public.open_exception('incorrect_address', t.id('o2'), 'suite number missing', 'sev3'));
select public.record_recovery_attempt(t.id('x1'), 'call recipient', false, 'no answer');
select public.record_recovery_attempt(t.id('x1'), 'text recipient', false, 'no reply');
select t.ok(public.record_recovery_attempt(t.id('x1'), 'call merchant', false, 'closed')='sev2', 'bounded retries escalate severity');
select t.throws(format($$select public.record_recovery_attempt(%L, 'again', false, null)$$, t.id('x1')), 'retry budget exhausted', 'retry budget enforced');
select t.throws(format($$select public.resolve_exception(%L, null, 'done', null)$$, t.id('x1')), 'exceptions_check', 'resolution requires root cause');
select public.resolve_exception(t.id('x1'), 'address_data', 'merchant corrected suite number', '{"note":"verified by phone"}');
select t.ok(public.detect_late_deliveries() >= 1, 'late delivery detection');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws(format($$select public.open_exception('missing_package', %L, 'x')$$, t.id('o2')), 'order not found', 'unassigned courier cannot open exceptions on others orders');

-- B12 ledger
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.settle_order(%L)$$, t.id('o1')), 'finance only', 'merchant cannot settle');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.settle_order(t.id('o1'));
select t.throws(format($$select public.settle_order(%L)$$, t.id('o1')), 'only delivered', 'double settlement blocked');
select t.ok((select sum(balance_cents) from public.trial_balance())=0, 'trial balance nets to zero');
select t.ok((select balance_cents from public.trial_balance() where account_code='4000')=-2899
  and (select balance_cents from public.trial_balance() where account_code='2000')=-(select courier_pay_cents from public.routes where id=t.id('r1')), 'revenue and courier payable recognized');
select public.record_tip(t.id('o1'), 300, 'tip-0001');
select public.record_tip(t.id('o1'), 300, 'tip-0001');
select t.ok((select balance_cents from public.trial_balance() where account_code='2300')=-300, 'tip idempotent, 100% to courier');
select t.throws($$select public.post_adjustment('adj-unbalanced-1', 'test unbalanced', '[{"account":"1000","amount_cents":100},{"account":"4000","amount_cents":-99}]')$$,
  'unbalanced', 'unbalanced journal rejected');
insert into ids select 'adj', public.post_adjustment('adj-balanced-1', 'insurance allocation true-up', '[{"account":"5200","amount_cents":35},{"account":"1000","amount_cents":-35}]');
select public.reverse_entry(t.id('adj'), 'posted to wrong period');
select t.throws(format($$select public.reverse_entry(%L, 'again')$$, t.id('adj')), 'already reversed', 'entry can be reversed once');
select t.throws($$update public.journal_lines set amount_cents = 1$$, '42501', 'journal lines immutable to clients');
select t.as_service();
select t.throws($$update public.journal_lines set amount_cents = 1$$, 'append-only', 'journal lines immutable even for service');
-- G13 duplicate payment callback
create temp table pay (k text, v jsonb); grant all on pay to public;
insert into pay select 'a', public.ingest_payment_event('simulated','evt_001','charge.succeeded',
  jsonb_build_object('organization_id','10000000-0000-0000-0000-00000000000a','order_id',t.id('o1'),'amount_cents',2899,'fee_cents',85), true);
insert into pay select 'b', public.ingest_payment_event('simulated','evt_001','charge.succeeded',
  jsonb_build_object('organization_id','10000000-0000-0000-0000-00000000000a','order_id',t.id('o1'),'amount_cents',2899,'fee_cents',85), true);
select t.ok((select (v->>'duplicate')::boolean from pay where k='b') and (select count(*) from public.journal_entries where kind='payment_received')=1,
  'G13: duplicate payment callback posts once');
select t.ok((select v->'result'->>'status' from (select public.ingest_payment_event('simulated','evt_002','charge.succeeded','{}',false) v) x)='rejected',
  'unverified callback signature rejected');
select t.ok((select balance_cents from public.trial_balance() where account_code='1100')=300, 'receivable reduced by payment (tip outstanding)');
-- settlement batch + reconciliation
select t.as_user('00000000-0000-0000-0000-0000000000f3');
insert into ids select 'batch', public.run_settlement_batch(current_date - 1, current_date + 1);
select t.ok(public.run_settlement_batch(current_date - 1, current_date + 1) = t.id('batch'), 'settlement batch idempotent per period');
select t.ok((select status from public.delivery_orders where id=t.id('o1'))='settled', 'order settled in batch');
-- B66: the batch creates payout instructions; nothing is paid until screening, finance approval and provider events
select t.ok((select count(*) from public.payout_instructions where settlement_batch_id = t.id('batch')) = 2
  and (select bool_and(status = 'HELD') from public.payout_instructions where settlement_batch_id = t.id('batch')), 'B66: batch creates held instructions (pay + tips; no screening yet)');
select t.ok((select balance_cents from public.trial_balance() where account_code='2000')=-(select courier_pay_cents from public.routes where id=t.id('r1'))
  and (select balance_cents from public.trial_balance() where account_code='2300')=-300, 'B66: the batch itself pays nothing');
select t.ok(public.run_settlement_batch(current_date - 1, current_date + 1) = t.id('batch')
  and (select count(*) from public.payout_instructions where settlement_batch_id = t.id('batch')) = 2, 'B66: re-running the batch creates no second instruction');
select t.throws($$select public.approve_payout((select id from public.payout_instructions where settlement_batch_id = t.id('batch') limit 1))$$, 'illegal payout transition',
  'B66: a held instruction cannot be approved');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
insert into ids select 'scr', public.request_screening(true, 'consent-v1');
select t.as_service();
select public.record_screening_result(t.id('scr'), 'SIMULATED_CLEAR', current_date + 365, 'synthetic');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.release_payout_hold(id), public.approve_payout(id) from public.payout_instructions where settlement_batch_id = t.id('batch') order by id;
select t.as_service();
select public.apply_payout_event(id, 'SUBMITTED', 'sim_sub_' || id), public.apply_payout_event(id, 'PAID', 'sim_paid_' || id)
  from public.payout_instructions where settlement_batch_id = t.id('batch') order by id;
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((public.reconcile_settlement_batch(t.id('batch')))->>'status'='reconciled', 'batch reconciles (balanced, payables cleared)');
select t.ok((select balance_cents from public.trial_balance() where account_code='2000')=0
  and (select balance_cents from public.trial_balance() where account_code='2300')=0, 'courier pay and tips paid out (simulated) after approval');
select t.ok((select bool_and(status = 'RECONCILED') from public.payout_instructions where settlement_batch_id = t.id('batch')), 'B66: paid instructions reconcile with their batch');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select -sum(amount_cents) from public.journal_lines where account_code in ('2000','2300') and amount_cents < 0)=(select courier_pay_cents from public.routes where id=t.id('r1')) + 300, 'courier sees own earnings ledger (pay + 300 tip)');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) from public.journal_lines)=0, 'other merchant sees no ledger lines');
-- G14 dispute & refund
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.transition_order(t.id('o1'), 'disputed', 'one stem broken on arrival');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok(exists (select 1 from public.exceptions where order_id=t.id('o1') and kind='dispute' and status='open'), 'G14: dispute exception opened');
select public.resolve_dispute(t.id('o1'), 'refund', 500, 'partial refund for damaged stem');
select t.ok((select status from public.delivery_orders where id=t.id('o1'))='closed'
  and (select balance_cents from public.trial_balance() where account_code='4100')=500
  and (select balance_cents from public.trial_balance() where account_code='2000')=0, 'G14: refund posted to contra revenue; courier pay protected');
select t.ok((select sum(debit_cents)=sum(credit_cents) and count(*) > 10 from public.export_journal(current_date - 1, current_date + 1)), 'accounting export balanced');

-- suspended courier & synthetic verification controls
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.set_courier_status('00000000-0000-0000-0000-0000000000e2', 'suspended', 'insurance lapse reported');
select t.as_service();
insert into ids values ('o3', t.ready_order('R-3')); insert into ids values ('r3', t.plan(t.id('o3'), '3 hours'));
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e2', 1300)$$, t.id('r3')), 'courier status suspended', 'G16: suspended courier cannot receive offers');
update app_private.settings set value = 'false' where key = 'allow_synthetic_verification';
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 1300)$$, t.id('r3')),
  'synthetic verification not accepted', 'synthetic screening never counts as verified outside local');
