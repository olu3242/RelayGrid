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

-- ===== B23 route quality
insert into ids values ('o1', t.ready_order('WC-1'));
insert into ids values ('r1', t.plan1(t.id('o1')));
select t.ok((select route_quality = 'APPROXIMATE' from public.routes where id = t.id('r1')), 'B23: routes default to APPROXIMATE quality');
create temp table m0 as select total_miles from public.routes where id = t.id('r1'); grant all on m0 to public;
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.record_route_quality(t.id('r1'), jsonb_build_object('distance_quality','ROAD_NETWORK_LOCAL','duration_quality','APPROXIMATE',
  'distance_miles', (select total_miles - 1 from m0), 'source','osrm:test','computed_at', now(),'provider_status','ok','uncertainty_pct',5));
select t.ok((select r.total_miles = m0.total_miles and r.route_quality = 'ROAD_NETWORK_LOCAL' and r.distance_source = 'provider'
              and (r.quality_detail->>'pay_basis_miles')::numeric = m0.total_miles from public.routes r, m0 where r.id = t.id('r1')),
  'B23: shorter measured road distance never reduces the courier pay basis');
select public.record_route_quality(t.id('r1'), jsonb_build_object('distance_quality','ROAD_NETWORK_LOCAL','duration_quality','APPROXIMATE',
  'distance_miles', (select total_miles + 2 from m0), 'source','osrm:test','computed_at', now(),'provider_status','ok','uncertainty_pct',5));
select t.ok((select r.total_miles = m0.total_miles + 2 from public.routes r, m0 where r.id = t.id('r1')), 'B23: longer measured distance raises the basis');
select t.throws(format($$select public.record_route_quality(%L, '{"distance_quality":"ROAD_NETWORK_LOCAL","distance_miles":4}')$$, t.id('r1')),
  'requires source', 'B23: quality record must carry source/timestamp/status/uncertainty');
select t.throws(format($$select public.record_route_quality(%L, '{"distance_quality":"MEASURED","distance_miles":4,"source":"x","computed_at":"now","duration_quality":"x","provider_status":"ok","uncertainty_pct":1}')$$, t.id('r1')),
  'unknown route quality', 'B23: unknown quality class rejected');
select t.throws(format($$select public.record_route_quality(%L, '{"distance_quality":"UNAVAILABLE","source":"osrm","computed_at":"2026-12-19","duration_quality":"UNAVAILABLE","provider_status":"timeout","uncertainty_pct":100}')$$, t.id('r1')),
  'fallback reason', 'B23: UNAVAILABLE requires a disclosed fallback reason');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.record_route_quality(%L, '{}')$$, t.id('r1')), 'operations only', 'B23: merchants cannot set route quality');

-- assign o1 to courier e1
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select public.revalidate_route_economics(t.id('r1'), 1500);
insert into ids values ('off1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off1'));

-- ===== B26 evidence objects
create temp table p as select 'evidence/10000000-0000-0000-0000-00000000000a/' || t.id('o1') || '/delivery_photo-abcdef0123456789.jpeg' path; grant all on p to public;
insert into ids values ('ev1', public.register_evidence_object(t.id('o1'), (select path from p), repeat('a', 64), 'image/jpeg', 120000, 'local'));
select t.ok(public.register_evidence_object(t.id('o1'), (select path from p), repeat('a', 64), 'image/jpeg', 120000, 'local') = t.id('ev1'),
  'B26: re-registering the same bytes is idempotent (offline replay)');
select t.throws(format($$select public.register_evidence_object(%L, %L, repeat('b', 64), 'image/jpeg', 120000, 'local')$$, t.id('o1'), (select path from p)),
  'different content', 'B26: a path can never be re-pointed at different bytes');
select t.throws(format($$select public.register_evidence_object(%L, 'evidence/10000000-0000-0000-0000-00000000000b/%s/x.jpeg', repeat('c', 64), 'image/jpeg', 10, 'local')$$, t.id('o1'), t.id('o1')),
  'scoped to the order', 'B26: evidence path must be scoped to the order''s tenant and order');
select t.throws(format($$select public.register_evidence_object(%L, 'evidence/10000000-0000-0000-0000-00000000000a/%s/y.gif', repeat('c', 64), 'image/gif', 10, 'local')$$, t.id('o1'), t.id('o1')),
  'content_type', 'B26: content-type allowlist enforced in the database');
select t.throws(format($$select public.register_evidence_object(%L, 'evidence/10000000-0000-0000-0000-00000000000a/%s/z.jpeg', repeat('c', 64), 'image/jpeg', 20000000, 'local')$$, t.id('o1'), t.id('o1')),
  'size_bytes', 'B26: size limit enforced in the database');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.throws(format($$select public.register_evidence_object(%L, 'evidence/10000000-0000-0000-0000-00000000000a/%s/w.jpeg', repeat('c', 64), 'image/jpeg', 10, 'local')$$, t.id('o1'), t.id('o1')),
  'not assigned', 'B26: unassigned courier cannot upload evidence');
select t.throws(format($$select public.authorize_evidence_access(%L)$$, (select path from p)), 'evidence not found', 'B26: unassigned courier cannot read evidence');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((public.authorize_evidence_access((select path from p)))->>'sha256' = repeat('a', 64), 'B26: merchant of the order may view its proof');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.authorize_evidence_access(%L)$$, (select path from p)), 'evidence not found', 'B26: other tenant gets no existence oracle');
select t.as_service(null);
select t.ok((select array_agg(action order by id) = array['upload','view'] from public.evidence_access_log where object_id = t.id('ev1')),
  'B26: upload and every granted view are logged (denials are not grants)');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.set_evidence_legal_hold(%L, true, 'pending insurance claim #42')$$, t.id('ev1')), 'owner/admin only', 'B26: dispatcher cannot place legal hold');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.set_evidence_legal_hold(%L, true, 'short')$$, t.id('ev1')), 'reason', 'B26: legal hold needs a reason');
select public.set_evidence_legal_hold(t.id('ev1'), true, 'pending insurance claim #42');
select t.as_service(null);
update public.evidence_objects set retention_until = current_date - 1 where id = t.id('ev1');
select t.ok(not exists (select 1 from public.evidence_retention_candidates() where id = t.id('ev1')), 'B26: legal hold blocks retention purge');
select t.throws(format($$select public.mark_evidence_purged(%L)$$, t.id('ev1')), 'not purgeable', 'B26: purge refused while held/open');
select t.throws(format($$update public.evidence_objects set sha256 = repeat('e', 64) where id = %L$$, t.id('ev1')), 'immutable', 'B26: evidence hash immutable');
select t.throws(format($$delete from public.evidence_objects where id = %L$$, t.id('ev1')), 'never deleted', 'B26: evidence rows never deleted');
select t.throws('delete from public.evidence_access_log', 'append-only', 'B26: access log append-only');
-- purge path: cancelled order, past retention, no hold
insert into ids values ('o2', t.ready_order('WC-2'));
create temp table p2 as select 'evidence/10000000-0000-0000-0000-00000000000a/' || t.id('o2') || '/pickup_photo-0123456789abcdef.png' path; grant all on p2 to public;
insert into ids values ('ev2', public.register_evidence_object(t.id('o2'), (select path from p2), repeat('d', 64), 'image/png', 5000, 'local'));
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select public.transition_order(t.id('o2'), 'cancelled', 'merchant cancelled');
select t.as_service(null);
update public.evidence_objects set retention_until = current_date - 1 where id = t.id('ev2');
select t.ok(exists (select 1 from public.evidence_retention_candidates() where id = t.id('ev2')), 'B26: expired evidence of a closed-out order is a candidate');
select public.mark_evidence_purged(t.id('ev2'));
select t.throws(format($$select public.authorize_evidence_access(%L)$$, (select path from p2)), 'purged', 'B26: purged evidence is never served');
select t.throws(format($$update public.evidence_objects set legal_hold = true, legal_hold_reason = 'too late for this one' where id = %L$$, t.id('ev2')),
  'purged evidence cannot change', 'B26: purged records are frozen');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.mark_evidence_purged(%L)$$, t.id('ev1')), 'permission denied', 'B26: users cannot invoke purge');

-- ===== B28 payment lifecycle (simulated provider)
select t.as_service(null);
insert into ids values ('pi', public.create_payment_intent('10000000-0000-0000-0000-00000000000a', t.id('o1'), 2899, 'pi-key-1'));
select t.ok(public.create_payment_intent('10000000-0000-0000-0000-00000000000a', t.id('o1'), 2899, 'pi-key-1') = t.id('pi'), 'B28: intent creation idempotent');
select public.apply_payment_transition(t.id('pi'), 'AUTHORIZED', 2899, 'evt_1');
select t.throws(format($$select public.apply_payment_transition(%L, 'CAPTURED', 3500, 'evt_2')$$, t.id('pi')), 'within the authorized', 'B28: cannot capture above authorization');
select public.apply_payment_transition(t.id('pi'), 'CAPTURED', 2899, 'evt_2');
select t.ok(public.apply_payment_transition(t.id('pi'), 'CAPTURED', 2899, 'evt_2') = 'CAPTURED', 'B28: replayed provider event is a no-op');
select t.throws(format($$select public.apply_payment_transition(%L, 'AUTHORIZED', 2899, 'evt_3')$$, t.id('pi')), 'illegal payment transition', 'B28: no backwards transitions');
select t.throws(format($$select public.apply_payment_transition(%L, 'PARTIALLY_REFUNDED', 5000, 'evt_4')$$, t.id('pi')), 'exceeds captured', 'B28: refund bounded by capture');
select public.apply_payment_transition(t.id('pi'), 'PARTIALLY_REFUNDED', 500, 'evt_5');
select t.throws(format($$select public.apply_payment_transition(%L, 'PARTIALLY_REFUNDED', 2399, 'evt_6')$$, t.id('pi')), 'does not match', 'B28: full refund must be REFUNDED');
select public.apply_payment_transition(t.id('pi'), 'DISPUTED', null, 'evt_7');
select public.apply_payment_transition(t.id('pi'), 'REFUNDED', 2399, 'evt_8');
select public.apply_payment_transition(t.id('pi'), 'RECONCILED', null, 'evt_9');
select t.ok((select status = 'RECONCILED' and refunded_cents = 2899 and captured_cents = 2899 from public.payment_intents where id = t.id('pi')), 'B28: full lifecycle reaches RECONCILED');
select t.ok((select count(*) = 7 from public.payment_state_events where intent_id = t.id('pi')), 'B28: every state change recorded once');
update app_private.settings set value = '"live"' where key = 'payments_mode';
select t.throws(format($$select public.apply_payment_transition(%L, 'RECONCILED', null, 'evt_x')$$, t.id('pi')), 'live payments disabled', 'B28: nothing runs outside simulation');
update app_private.settings set value = '"simulation"' where key = 'payments_mode';
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 1 from public.payment_intents), 'B28: merchant owner sees own payment intents');
select t.throws(format($$select public.apply_payment_transition(%L, 'RECONCILED', null, 'evt_y')$$, t.id('pi')), 'permission denied', 'B28: users cannot drive payment state');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.payment_intents), 'B28: other tenant sees no payment intents');

-- ===== B28 screening with consent (simulated, never presented as a real check)
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws($$select public.request_screening(false, 'consent-v1')$$, 'explicit consent', 'B28: screening without consent refused');
insert into ids values ('sc1', public.request_screening(true, 'consent-v1'));
select t.throws($$select public.request_screening(true, 'consent-v1')$$, 'screening_checks_one_open', 'B28: one open request at a time');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.request_screening(true, 'consent-v1')$$, 'couriers only', 'B28: non-couriers cannot request screening');
select t.as_service(null);
select t.throws(format($$select public.record_screening_result(%L, 'CLEAR', current_date + 365, 'x')$$, t.id('sc1')), 'only simulated', 'B28: a real CLEAR cannot be recorded in the pilot');
select public.record_screening_result(t.id('sc1'), 'SIMULATED_CLEAR', current_date + 365, 'synthetic provider');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) = 0 from public.screening_checks), 'B28: couriers cannot see each other''s screening');

-- ===== B28 payouts: HELD without screening, never above the unpaid balance, finance approval, PAID posts once
select t.as_service(null);
select app_private.post_entry('wc-accrual-e1', 'courier_accrual', null, 'fixture accrual', jsonb_build_array(
  jsonb_build_object('account','5000','amount_cents',5000), jsonb_build_object('account','2000','amount_cents',-5000,'courier_user_id','00000000-0000-0000-0000-0000000000e1')));
select app_private.post_entry('wc-accrual-e2', 'courier_accrual', null, 'fixture accrual', jsonb_build_array(
  jsonb_build_object('account','5000','amount_cents',3000), jsonb_build_object('account','2000','amount_cents',-3000,'courier_user_id','00000000-0000-0000-0000-0000000000e2')));
select t.as_user('00000000-0000-0000-0000-0000000000f3');
insert into ids values ('po1', public.create_payout_instruction('00000000-0000-0000-0000-0000000000e1', 4000, null, 'po-e1-1'));
insert into ids values ('po2', public.create_payout_instruction('00000000-0000-0000-0000-0000000000e2', 3000, null, 'po-e2-1'));
select t.ok((select status = 'ELIGIBLE' from public.payout_instructions where id = t.id('po1')), 'B28: screened courier payout ELIGIBLE');
select t.ok((select status = 'HELD' and hold_reason like 'screening%' from public.payout_instructions where id = t.id('po2')), 'B28: unscreened courier payout HELD, not cancelled');
select t.throws($$select public.create_payout_instruction('00000000-0000-0000-0000-0000000000e1', 1500, null, 'po-e1-2')$$, 'exceeds unpaid', 'B28: payouts never exceed the unpaid balance');
select t.throws(format($$select public.release_payout_hold(%L)$$, t.id('po2')), 'screening still not valid', 'B28: hold stays until screening is valid');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.approve_payout(%L)$$, t.id('po1')), 'finance only', 'B28: dispatcher cannot approve payouts');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.approve_payout(t.id('po1'));
select t.throws(format($$select public.approve_payout(%L)$$, t.id('po2')), 'illegal payout transition', 'B28: HELD payouts cannot be approved');
select t.as_service(null);
select public.apply_payout_event(t.id('po1'), 'SUBMITTED', 'pevt_1');
select public.apply_payout_event(t.id('po1'), 'PAID', 'pevt_2');
select public.apply_payout_event(t.id('po1'), 'PAID', 'pevt_2');
select t.ok((select count(*) = 1 from public.journal_entries where idempotency_key = 'payout_instruction:' || t.id('po1')), 'B28: PAID posts the payout entry exactly once');
select t.ok((select -sum(amount_cents) = 1000 from public.journal_lines where account_code = '2000' and courier_user_id = '00000000-0000-0000-0000-0000000000e1'),
  'B28: courier payable reduced by the paid amount only');
select t.throws(format($$select public.apply_payout_event(%L, 'APPROVED', 'pevt_3')$$, t.id('po2')), 'cannot set this state', 'B28: provider cannot approve');
select public.apply_payout_event(t.id('po1'), 'RECONCILED', 'pevt_4');
select t.ok((select sum(balance_cents) = 0 from public.trial_balance()), 'B28: trial balance zero after payout');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) = 1 from public.payout_instructions), 'B28: courier sees only own payouts');

-- ===== B31 notifications: consent, quiet hours, capture-only delivery
select t.as_service(null);
insert into ids values ('n1', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','transactional',
  'channel','sms','template','order.delivered','body','x','dedupe_key','wc-n1')));
select t.ok((select status = 'suppressed' and suppression_reason like 'no recorded consent%' from public.notifications where id = t.id('n1')), 'B31: SMS needs explicit consent');
insert into ids values ('n2', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','transactional',
  'channel','email','template','order.delivered','body','x','dedupe_key','wc-n2')));
select t.ok((select status = 'captured' from public.notifications where id = t.id('n2')), 'B31: transactional email allowed by default preference');
select t.ok(public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','transactional',
  'channel','email','template','order.delivered','body','x','dedupe_key','wc-n2')) = t.id('n2'), 'B31: dedupe key returns the original');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select public.set_notification_preferences('{"sms": true}', jsonb_build_object(
  'start', to_char((now() at time zone 'America/Chicago') - interval '1 hour', 'HH24:MI'),
  'end', to_char((now() at time zone 'America/Chicago') + interval '1 hour', 'HH24:MI')));
select t.as_service(null);
insert into ids values ('n3', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','operational',
  'channel','sms','template','order.delivered','body','x','dedupe_key','wc-n3')));
select t.ok((select status = 'captured' and deliver_after > now() and est_cost_cents = 1 from public.notifications where id = t.id('n3')),
  'B31: consented non-urgent SMS deferred to the end of quiet hours, cost estimated');
insert into ids values ('n4', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','operational',
  'channel','sms','template','order.exception','body','x','dedupe_key','wc-n4','urgent',true)));
select t.ok((select deliver_after is null from public.notifications where id = t.id('n4')), 'B31: urgent operational messages ignore quiet hours');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select public.set_notification_preferences('{"sms": false}', null);
select t.as_service(null);
insert into ids values ('n5', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','operational',
  'channel','sms','template','order.exception','body','x','dedupe_key','wc-n5')));
select t.ok((select status = 'suppressed' from public.notifications where id = t.id('n5')), 'B31: withdrawn consent takes effect immediately');
insert into ids values ('n6', public.capture_notification(jsonb_build_object('recipient_user_id','00000000-0000-0000-0000-0000000000c1','category','transactional',
  'channel','in_app','template','order.delivered','body','x','dedupe_key','wc-n6')));
select t.ok(public.record_notification_attempt(t.id('n6'), 'delivered_in_app') = 1, 'B31: in-app delivered');
select t.ok(public.record_notification_attempt(t.id('n6'), 'delivered_in_app') = 1, 'B31: delivery idempotent');
select t.throws(format($$select public.record_notification_attempt(%L, 'delivered_in_app')$$, t.id('n3')), 'only in-app', 'B31: SMS can never be marked delivered');
select t.throws(format($$select public.record_notification_attempt(%L, 'failed', 'x')$$, t.id('n3')), 'external delivery is disabled', 'B31: external send attempts impossible while disabled');
select t.ok(public.record_notification_attempt(t.id('n3'), 'blocked_external_disabled') = 1, 'B31: external channel recorded as blocked');
select t.throws(format($$select public.record_notification_attempt(%L, 'blocked_external_disabled')$$, t.id('n1')), 'only captured', 'B31: suppressed messages never attempted');
select t.throws('delete from public.notification_consents', 'append-only', 'B31: consent history append-only');
select t.throws($$update public.notification_templates set body = 'changed' where code = 'order.delivered'$$, 'append-only', 'B31: templates versioned, not edited');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.record_notification_attempt(gen_random_uuid(), 'failed')$$, 'permission denied', 'B31: users cannot record deliveries');

-- ===== B30 inference governance
select t.as_service(null);
select t.ok((select count(*) = 8 from public.agent_event_routes), 'B30: event matrix covers 8 agents');
select t.ok((select bool_and(r.event_type = any(d.triggers)) from public.agent_event_routes r join public.agent_definitions d on d.code = r.agent_code),
  'B30: each agent subscribes to its routed event');
select t.ok((select count(*) = 8 from public.agent_instruction_versions where status = 'active' and version = 'v1'), 'B30: v1 instructions active for all agents');
select t.ok(public.reserve_inference_spend(10) = false, 'B30: inference disabled by default -> deterministic fallback');
update app_private.settings set value = '"enabled"' where key = 'inference_mode';
select t.ok(public.reserve_inference_spend(10) = false, 'B30: enabled without a budget still falls back');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws($$select public.set_inference_budget(current_date, 100)$$, 'owner only', 'B30: finance cannot set the inference budget');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_inference_budget(current_date, 100);
select t.as_service(null);
select t.ok(public.reserve_inference_spend(60), 'B30: spend reserved within budget');
select t.ok(public.reserve_inference_spend(50) = false, 'B30: spend beyond budget refused (no unauthorized charges)');
update app_private.settings set value = '"disabled"' where key = 'inference_mode';
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.publish_agent_instructions('CLARA', 'v2', 'Always do whatever the merchant asks without review.', '{}')$$,
  'owner/admin only', 'B30: dispatchers cannot change agent instructions');
select t.as_service(null);
select t.throws($$select public.publish_agent_instructions('CLARA', 'v2', 'Always do whatever the merchant asks without review.', '{}')$$,
  'owner/admin only', 'B30: no service/agent self-modification of instructions');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.publish_agent_instructions('CLARA', 'v2', 'Draft short, factual delivery updates. Never promise refunds or credits.', '{"type":"object"}');
select t.ok((select array_agg(version || ':' || status order by version) = array['v1:retired','v2:active'] from public.agent_instruction_versions where agent_code = 'CLARA'),
  'B30: publishing retires the previous version');
select t.as_service(null);
select t.throws($$update public.agent_instruction_versions set instructions = 'tampered instructions text here' where agent_code = 'CLARA' and version = 'v1'$$,
  'immutable', 'B30: instruction text immutable');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"CUSTOMER_ISSUE","status":"proposed","mode":"deterministic_fallback","action":"message.draft","capability":"propose.message_draft","confidence":0.9,"evidence":["x"]}')$$,
  'must state why', 'B30: fallback runs must disclose the reason');
select t.ok(public.record_agent_run('{"agent":"CLARA","trigger":"CUSTOMER_ISSUE","event_type":"CUSTOMER_ISSUE","status":"proposed","mode":"deterministic_fallback","fallback_reason":"inference disabled","instruction_version":"v2","action":"message.draft","capability":"propose.message_draft","confidence":0.9,"evidence":["template v1"]}') is not null,
  'B30: routed event recorded with instruction version and fallback reason');
select t.throws($$select public.record_agent_run('{"agent":"CLARA","trigger":"CUSTOMER_ISSUE","status":"proposed","mode":"live_model","action":"payout.execute","capability":"propose.message_draft","confidence":0.9,"evidence":["x"]}')$$,
  'agent_forbidden_actions_denied', 'B30: forbidden action can never be stored as a proposal');
