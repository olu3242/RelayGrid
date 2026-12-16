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

-- ===== B24 revalidation before dispatch
insert into ids values ('o1', t.ready_order('REC-1')), ('o2', t.ready_order('REC-2'));
insert into ids values ('r1', t.plan2(t.id('o1'), t.id('o2'), '5 minutes'));
select t.ok((select economic_status from public.routes where id = t.id('r1')) = 'unchecked', 'new route starts unchecked');
select t.ok((public.revalidate_route_economics(t.id('r1'), 1700))->>'status' = 'approved', 'B24: two-order route approved at floor-safe pay');
select t.ok((select economic_status = 'approved' and revenue_cents = 5798 from public.routes where id = t.id('r1')), 'decision + live revenue persisted');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select public.revalidate_route_economics(%L)$$, t.id('r1')), 'operations only', 'merchant cannot revalidate routes');
select t.as_service('00000000-0000-0000-0000-0000000000f2');

insert into ids values ('o9', t.ready_order('ECON-9'));
insert into ids values ('r9', t.plan1(t.id('o9'), '2 hours'));
select t.ok((public.revalidate_route_economics(t.id('r9'), 2700))->>'status' = 'deferred', 'B24: unprofitable route with time left is deferred');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', %s)$$, t.id('r9'), t.offer_pay(t.id('r9'), '00000000-0000-0000-0000-0000000000e1')),
  'route economics deferred', 'B24: deferred route cannot be offered');
select t.ok((public.revalidate_route_economics(t.id('r9'), 1300))->>'status' = 'approved', 'route re-approved at a viable pay');
insert into ids values ('o10', t.ready_order('ECON-10')), ('o11', t.ready_order('ECON-11'));
insert into ids values ('r10', t.plan2(t.id('o10'), t.id('o11'), '10 minutes'));
select public.revalidate_route_economics(t.id('r10'), 1300);
select public.transition_order(t.id('o11'), 'cancelled', 'merchant cancelled before dispatch');
select t.ok((select revenue_cents = 2899 and economic_status = 'unchecked' from public.routes where id = t.id('r10')),
  'B24: cancellation on an open route updates live revenue and forces re-validation');
select t.ok((public.revalidate_route_economics(t.id('r10'), 2750))->>'status' = 'rejected', 'B24: unprofitable route with no time left is rejected');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', %s)$$, t.id('r10'), t.offer_pay(t.id('r10'), '00000000-0000-0000-0000-0000000000e1')),
  'route economics rejected', 'B24: rejected route blocked from dispatch');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 200)$$, t.id('r1')),
  'guaranteed pay 200 below minimum', 'G06 regression: $2 offer still refused on an approved route');

-- ===== B27 failure on a shared route, custody-gated detach, attempt pay once
insert into ids values ('off1', public.create_route_offer(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off1'));
select public.transition_order(o, 'arrived_pickup') from unnest(array[t.id('o1'), t.id('o2')]) o;
select public.record_custody_event(o, 'pickup_scan', 'rec-pk-' || o, null, null, '{}', null, null, now()) from unnest(array[t.id('o1'), t.id('o2')]) o;
select public.transition_order(o, 'picked_up') from unnest(array[t.id('o1'), t.id('o2')]) o;
select public.transition_order(o, 'in_transit') from unnest(array[t.id('o1'), t.id('o2')]) o;
select public.transition_order(t.id('o1'), 'arrived_dropoff');
select public.record_custody_event(t.id('o1'), 'failed_attempt_photo', 'rec-fa-1', repeat('f', 64),
  'evidence/10000000-0000-0000-0000-00000000000a/' || t.id('o1') || '/attempt.jpg', '{}', 29.476, -98.4651, now());
select public.report_delivery_failure(t.id('o1'), 'incorrect_address', 'house number does not exist');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.transition_order(%L, 'planned', 'try again tomorrow')$$, t.id('o1')),
  'recover_failed_order', 'L10: direct failed -> planned refused while the order is attached to its route');
select t.throws(format($$select public.recover_failed_order(%L, 'address_correction', 'merchant sent corrected address',
  '{"dropoff_address":"6100 Broadway, San Antonio, TX","dropoff_postal_code":"78209","dropoff_lat":29.4790,"dropoff_lng":-98.4640}', 'rec-key-0001')$$, t.id('o1')),
  'custody unresolved', 'B27: re-planning refused until the package is handed back');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.record_custody_event(t.id('o1'), 'return_handoff', 'rec-rh-1', null, null, '{"received_by":"shop counter"}', null, null, now());
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws(format($$select public.recover_failed_order(%L, 'redeliver', 'courier self-recovery', '{}', 'rec-key-0000')$$, t.id('o1')),
  'operations only', 'couriers cannot recover orders');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.recover_failed_order(%L, 'address_correction', 'corrected address',
  '{"dropoff_address":"1 Far Away Rd","dropoff_postal_code":"78258","dropoff_lat":29.63,"dropoff_lng":-98.49}', 'rec-key-0002')$$, t.id('o1')),
  'outside the service area', 'B27: corrected destination must be in the service area');
insert into ids values ('rec1', public.recover_failed_order(t.id('o1'), 'address_correction', 'merchant sent corrected address',
  '{"dropoff_address":"6100 Broadway, San Antonio, TX","dropoff_postal_code":"78209","dropoff_lat":29.4790,"dropoff_lng":-98.4640}', 'rec-key-0001'));
select t.ok((select status = 'ready_for_pickup' and route_id is null and dropoff_address like '6100 Broadway%' from public.delivery_orders where id = t.id('o1')),
  'G30: order detached, corrected and ready for re-planning');
select t.ok((select count(*) = 2 from public.route_stops where route_id = t.id('r1') and order_id = t.id('o1')), 'G30: original route stops kept as history');
select t.ok((select count(*) = 3 from public.custody_events where order_id = t.id('o1')), 'G30: custody evidence preserved');
select t.ok((select attempt_pay_cents = (select r.courier_pay_cents / 2 + case when r.courier_pay_cents % 2 = 1 and (a.created_at, a.id) < (b.created_at, b.id) then 1 else 0 end from public.routes r, public.delivery_orders a, public.delivery_orders b where r.id = t.id('r1') and a.id = t.id('o1') and b.id = t.id('o2')) and from_route_id = t.id('r1') from public.order_recoveries where id = t.id('rec1')), 'G30: attempt pay share recorded');
select t.ok(public.recover_failed_order(t.id('o1'), 'address_correction', 'duplicate click', '{}', 'rec-key-0001') = t.id('rec1'),
  'G31: duplicate recovery request returns the original recovery');
select t.throws(format($$select public.recover_failed_order(%L, 'redeliver', 'second attempt', '{}', 'rec-key-0003')$$, t.id('o1')),
  'only failed orders', 'G31: a recovered order cannot be recovered again');
select t.as_service(null);
select t.ok((select count(*) = 1 from public.journal_entries where idempotency_key like 'courier:' || t.id('o1') || '%'), 'G31: attempt pay posted once');
select t.ok((select status = 'in_progress' from public.routes where id = t.id('r1')), 'partial route failure: route continues for the other order');
select t.ok((select count(*) >= 1 from public.exceptions where order_id = t.id('o1') and recovery_log @> '[{"action":"recovery:address_correction"}]'),
  'recovery recorded on the open exception');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('o2'), 'arrived_dropoff');
select public.record_custody_event(t.id('o2'), 'delivery_photo', 'rec-dp-2', repeat('d', 64),
  'evidence/10000000-0000-0000-0000-00000000000a/' || t.id('o2') || '/delivery.jpg', '{}', null, null, now());
select public.transition_order(t.id('o2'), 'delivered');
select t.ok((select status = 'completed' from public.routes where id = t.id('r1')), 'route completes when its remaining order is delivered');
select t.ok(not exists (select 1 from public.capacity_reservations where route_id = t.id('r1') and upper(during) > now() + interval '1 second'),
  'courier capacity released at completion');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select public.settle_order(t.id('o2'));
select t.ok((select sum(-l.amount_cents) = (select courier_pay_cents from public.routes where id = t.id('r1')) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
  where l.account_code = '2000' and e.order_id in (t.id('o1'), t.id('o2'))), 'route pay paid exactly once across detached + delivered orders');
select t.ok((select sum(balance_cents) = 0 from public.trial_balance()), 'ledger balanced');

-- same-route retry and return recovery
insert into ids values ('o3', (select t.ready_order('REC-3')));
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('r3', t.plan1(t.id('o3'), '5 minutes'));
insert into ids values ('off3', public.create_route_offer(t.id('r3'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r3'), '00000000-0000-0000-0000-0000000000e1')));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.accept_offer(t.id('off3'));
select public.transition_order(t.id('o3'), 'arrived_pickup');
select public.record_custody_event(t.id('o3'), 'pickup_scan', 'rec-pk-3', null, null, '{}', null, null, now());
select public.transition_order(t.id('o3'), 'picked_up');
select public.transition_order(t.id('o3'), 'in_transit');
select public.report_delivery_failure(t.id('o3'), 'vehicle_breakdown', 'flat tyre, fixed in 20 minutes');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.recover_failed_order(t.id('o3'), 'retry_same_route', 'tyre fixed; continue', '{}', 'rec-key-0030');
select t.ok((select status = 'in_transit' and route_id = t.id('r3') from public.delivery_orders where id = t.id('o3')), 'same-route retry keeps the order on its route');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.report_delivery_failure(t.id('o3'), 'vehicle_breakdown', 'engine failure');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.recover_failed_order(t.id('o3'), 'return', 'vehicle out of service; return to merchant', '{}', 'rec-key-0031');
select t.ok((select status = 'return_required' from public.delivery_orders where id = t.id('o3')), 'return recovery starts the return flow');
select t.as_service(null);
select t.throws($$update public.order_recoveries set reason = 'edited'$$, 'append-only', 'recovery records are append-only');

-- ===== B29 return billing decision table
select t.as_user('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('ra1', public.assess_return(t.id('o1'), 'redelivery', 'merchant_wrong_address', 'merchant typo in house number', 'ret-key-0001'));
select t.ok((select scenario = 'A' and decision = 'charge_merchant' and amount_cents = 999 and pricing_snapshot->>'source' = 'return_policy'
  and pricing_snapshot->>'policy_version' = 'return-billing-v1' from public.return_assessments where id = t.id('ra1')), 'G32 A: wrong address -> merchant redelivery charge (policy snapshot)');
select t.throws(format($$select public.assess_return(%L, 'redelivery', 'platform_failure', 'x', 'ret-key-0002')$$, t.id('o1')),
  'already assessed', 'one live assessment per order and charge kind');
select t.throws(format($$select public.bill_return_assessment(%L)$$, t.id('ra1')), 'finance only', 'ops cannot bill');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
insert into ids values ('je1', public.bill_return_assessment(t.id('ra1')));
select t.ok(public.bill_return_assessment(t.id('ra1')) = t.id('je1'), 'billing is idempotent');
select t.ok((select sum(l.amount_cents) filter (where account_code = '1100') = 999 and sum(l.amount_cents) filter (where account_code = '4000') = -999
  from public.journal_lines l where l.entry_id = t.id('je1')), 'merchant charge posted 1100/4000');
select t.as_service(null);
select t.throws(format($$update public.return_assessments set amount_cents = 1 where id = %L$$, t.id('ra1')), 'immutable', 'pricing snapshot immutable');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 1 from public.return_assessments), 'merchant sees own return assessments');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.return_assessments), 'other merchant sees none');

-- merchant agreements (versioned, immutable)
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a', '{"return_cents":1}')$$, 'platform owner', 'merchant cannot set own agreement');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a', '{"return_cents":1}')$$, 'platform owner', 'dispatcher cannot set agreements');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws($$select public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a', '{"return_cents":-5}')$$, 'non-negative integer', 'negative terms refused');
select t.throws($$select public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a', '{"bonus_cents":5}')$$, 'known keys', 'unknown terms refused');
insert into ids values ('ag1', public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a', '{"return_cents":650,"redelivery_cents":800}', 'pilot draft v1'));
insert into ids values ('ag2', public.set_merchant_agreement('10000000-0000-0000-0000-00000000000a',
  '{"return_cents":650,"redelivery_cents":800,"recipient_unavailable_return_cents":500,"standard_cents":1499,"extra_stop_cents":300,"waiting_free_minutes":5,"waiting_cents_per_minute":40,"cancellation_cents":300,"minimum_monthly_orders":60}', 'v2 adds recipient-unavailable terms'));
select t.ok((select status = 'superseded' from public.merchant_agreements where id = t.id('ag1'))
  and (select status = 'active' and version = 2 from public.merchant_agreements where id = t.id('ag2')), 'new agreement version supersedes the old');
select t.as_service(null);
select t.throws(format($$update public.merchant_agreements set terms = '{}' where id = %L$$, t.id('ag2')), 'immutable', 'agreement terms immutable');

-- scenario C with contract (Alamo) vs without (Pearl); D, E, F; adjudication
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('oc', t.ready_order('RET-C')), ('od', t.ready_order('RET-D')), ('oe', t.ready_order('RET-E')), ('of', t.ready_order('RET-F')),
  ('oc2', t.ready_order('RET-C2', '10000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-0000000000b1')), ('og', t.ready_order('RET-G'));
select t.mark_failed_history(t.id(k)) from unnest(array['oc','od','oe','of','oc2']) k;
select t.throws(format($$select public.assess_return(%L, 'return', 'unclear', 'x', 'ret-key-0009')$$, t.id('og')),
  'failed attempt', 'orders without a failed attempt or return cannot be assessed');
insert into ids values ('ac', public.assess_return(t.id('oc'), 'return', 'recipient_unavailable', 'no answer x3', 'ret-key-0010'));
select t.ok((select scenario = 'C' and decision = 'charge_merchant' and amount_cents = 500 and (pricing_snapshot->>'agreement_version')::int = 2
  from public.return_assessments where id = t.id('ac')), 'G33 C: recipient unavailable charged per agreement v2');
insert into ids values ('ac2', public.assess_return(t.id('oc2'), 'return', 'recipient_unavailable', 'no answer', 'ret-key-0011'));
select t.ok((select scenario = 'C' and decision = 'hold' and amount_cents = 0 and status = 'open' from public.return_assessments where id = t.id('ac2')),
  'G33 C: no contractual terms -> hold, no charge');
insert into ids values ('ad', public.assess_return(t.id('od'), 'return', 'courier_error', 'scanned wrong parcel', 'ret-key-0012'));
select t.ok((select scenario = 'D' and decision = 'platform_review' and amount_cents = 0 from public.return_assessments where id = t.id('ad')), 'G34 D: courier error -> platform review, no merchant charge');
insert into ids values ('ae', public.assess_return(t.id('oe'), 'return', 'platform_failure', 'routing outage', 'ret-key-0013'));
select t.ok((select scenario = 'E' and decision = 'no_charge' and status = 'closed' from public.return_assessments where id = t.id('ae')), 'G34 E: platform failure -> no charge');
insert into ids values ('af', public.assess_return(t.id('of'), 'return', 'unclear', 'conflicting statements', 'ret-key-0014'));
select t.ok((select scenario = 'F' and decision = 'hold' from public.return_assessments where id = t.id('af')), 'G35 F: unclear -> hold for adjudication');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.adjudicate_return(%L, 'merchant_requested', 'merchant confirmed they asked for the return', 'adj-key-0001')$$, t.id('af')),
  'platform owner', 'dispatchers cannot adjudicate');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws(format($$select public.adjudicate_return(%L, 'merchant_requested', 'short', 'adj-key-0001')$$, t.id('af')), 'rationale', 'adjudication needs a rationale');
select t.throws(format($$select public.adjudicate_return(%L, 'unclear', 'trying to re-decide a charge', 'adj-key-0002')$$, t.id('ac')),
  'only held', 'charged assessments cannot be adjudicated');
insert into ids values ('af2', public.adjudicate_return(t.id('af'), 'merchant_requested', 'merchant confirmed by email they asked for the return', 'adj-key-0001'));
select t.ok((select status = 'superseded' from public.return_assessments where id = t.id('af'))
  and (select scenario = 'B' and decision = 'charge_merchant' and amount_cents = 650 and supersedes_id = t.id('af') from public.return_assessments where id = t.id('af2')),
  'G43: adjudication supersedes the hold with an agreement-priced merchant charge');
select t.as_service(null);
select t.ok(exists (select 1 from public.audit_events where action = 'return.assessed' and entity_id = t.id('af2')::text), 'assessment audited');

-- ===== commercial validation (no fabricated commitments)
select t.as_user('00000000-0000-0000-0000-0000000000f1');
insert into ids values ('p1', public.create_prospect('{"business_name":"Synthetic Florist Prospect","category":"florist","postal_code":"78209"}'));
select t.as_service(null);
select t.throws(format($$select public.record_validation_step(%L, 'INTERVIEWED', '{"interviewed_on":"2026-12-14","notes":"automated attempt to record an interview"}')$$, t.id('p1')),
  'signed-in platform owner', 'automation cannot record commercial validation');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.record_validation_step(%L, 'PILOT_COMMITTED', '{"signed_ref":"x","committed_by":"y"}')$$, t.id('p1')),
  'one at a time', 'stages cannot be skipped');
select t.throws(format($$select public.record_validation_step(%L, 'INTERVIEWED', '{}')$$, t.id('p1')), 'evidence required', 'interview needs evidence');
select public.record_validation_step(t.id('p1'), 'INTERVIEWED', '{"interviewed_on":"2026-12-14","notes":"synthetic test interview notes for validation"}');
select t.ok((public.commercial_validation_summary()->>'interviews')::int = 1 and (public.commercial_validation_summary()->>'pilot_commitments')::int = 0,
  'validation summary counts evidence, commitments remain zero');
