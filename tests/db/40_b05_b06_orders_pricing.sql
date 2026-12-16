-- B05 orders + B06 pricing policy invariants.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.quote(o uuid, viable boolean default true, price int default 1899) returns uuid language sql as $$
  select public.record_quote(o, (select version from public.delivery_orders where id=o), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(o)),
    'price_cents',price,'courier_pay_cents',t.floor_pay(o,1100),'variable_costs_cents',120,'contribution_cents',price-1220,'distance_source','approximate',
    'economically_viable',viable))
$$;

-- creation & idempotency
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids values ('o1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('INV-1001'), 'idem-key-0001'));
select t.ok(public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('INV-1001'), 'idem-key-0001') = (select v from ids where k='o1'),
            'retry with same idempotency key returns the same order');
select t.throws($$select public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('INV-1001'), 'idem-key-0002')$$,
                'possible duplicate', 'duplicate merchant reference within 24h rejected');
select t.throws($$select public.create_order('10000000-0000-0000-0000-00000000000a',
                  t.order_payload('INV-2') || '{"dropoff_postal_code":"78249"}', 'idem-key-0003')$$, 'outside the service area', 'drop-off outside pilot area rejected');
select t.throws($$select public.create_order('10000000-0000-0000-0000-00000000000b', t.order_payload('X'), 'idem-key-0004')$$,
                'not permitted', 'cannot create orders for another merchant');
select t.ok((select status from public.delivery_orders where id=(select v from ids where k='o1'))='draft', 'new order is draft');
select t.ok((select territory_id from public.delivery_orders)='20000000-0000-0000-0000-000000000001', 'territory resolved from postal code');
-- multi-stop
insert into ids values ('ms', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('INV-MS') ||
  '{"additional_stops":[{"address":"200 E Grayson St","postal_code":"78215","lat":29.4428,"lng":-98.4806}]}', 'idem-key-ms01'));
select t.ok((select count(*) from public.order_stops where order_id=(select v from ids where k='ms'))=1, 'multi-stop order stores additional stops');
-- batch all-or-nothing
select t.throws($$select public.create_orders_batch('10000000-0000-0000-0000-00000000000a',
  jsonb_build_array(t.order_payload('B-1'), t.order_payload('B-2') || '{"dropoff_postal_code":"99999"}'), 'batch-key-01')$$,
  'row 2', 'batch import reports failing row');
select t.ok((select count(*) from public.delivery_orders where merchant_reference like 'B-%')=0, 'failed batch leaves no partial orders');
select t.ok(cardinality(public.create_orders_batch('10000000-0000-0000-0000-00000000000a',
  jsonb_build_array(t.order_payload('B-1'), t.order_payload('B-2')), 'batch-key-01'))=2, 'valid batch creates all rows');
select t.ok(cardinality(public.create_orders_batch('10000000-0000-0000-0000-00000000000a',
  jsonb_build_array(t.order_payload('B-1'), t.order_payload('B-2')), 'batch-key-01'))=2
  and (select count(*) from public.delivery_orders where merchant_reference like 'B-%')=2, 'batch replay is idempotent');
reset role;

-- quoting is service-only; transitions validated
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select t.quote((select v from ids where k='o1'))$$, '42501', 'clients cannot record quotes');
select t.throws($$select public.transition_order((select v from ids where k='o1'), 'confirmed')$$, 'invalid transition draft -> confirmed', 'cannot confirm an unquoted order');
select t.throws($$select public.transition_order((select v from ids where k='o1'), 'quoted')$$, 'not permitted', 'merchant cannot self-quote via transition');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.quote((select v from ids where k='o1'));
select t.ok((select status from public.delivery_orders where id=(select v from ids where k='o1'))='quoted', 'service quote moves order to quoted');
select t.throws($$select t.quote((select v from ids where k='o1'))$$, 'cannot quote', 'cannot quote twice without amendment');
select t.throws($$select public.record_quote((select v from ids where k='ms'), (select version from public.delivery_orders where id=(select v from ids where k='ms')),
  '{"pricing_version":"old-v0","compensation_version":"pilot-courier-comp-v1"}')$$, 'inactive policy', 'quote must use active policy versions');
select t.throws($$select public.record_quote((select v from ids where k='ms'), (select version from public.delivery_orders where id=(select v from ids where k='ms')),
  '{"pricing_version":"pilot-pricing-v1","compensation_version":"pilot-courier-comp-v1"}')$$, 'inactive policy', 'D-016: retired v1 policy cannot be used for new quotes');
select t.ok(not exists (select 1 from public.delivery_orders where id=(select v from ids where k='ms') and status <> 'draft'), 'failed quote leaves order unchanged');
select t.throws($$update public.order_quotes set price_cents = 1$$, 'append-only', 'quotes are immutable');

select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select public.transition_order(%L, 'confirmed', null, 1)$$, (select v from ids where k='o1')), 'version conflict', 'stale version rejected');
select public.transition_order((select v from ids where k='o1'), 'confirmed', null, (select version from public.delivery_orders where id=(select v from ids where k='o1')));
select public.transition_order((select v from ids where k='o1'), 'ready_for_pickup');
select t.throws(format($$select public.transition_order(%L, 'planned')$$, (select v from ids where k='o1')), 'not permitted', 'merchant cannot plan routes');
select t.throws(format($$select public.transition_order(%L, 'delivered')$$, (select v from ids where k='o1')), 'invalid transition', 'cannot skip to delivered');
select t.throws(format($$select public.amend_order(%L, %s, '{"recipient_name":"Rosa Q","status":"delivered"}', 'fix')$$,
  (select v from ids where k='o1'), (select version from public.delivery_orders where id=(select v from ids where k='o1'))),
  'field status cannot be amended', 'amendment whitelist enforced');
select public.amend_order((select v from ids where k='o1'), (select version from public.delivery_orders where id=(select v from ids where k='o1')),
  '{"recipient_name":"Rosa Q"}', 'recipient name typo');
select t.ok((select status='ready_for_pickup' and recipient_name='Rosa Q' from public.delivery_orders where id=(select v from ids where k='o1')),
  'non-price amendment keeps status');
select public.amend_order((select v from ids where k='o1'), (select version from public.delivery_orders where id=(select v from ids where k='o1')),
  '{"dropoff_address":"300 Alamo Plaza","dropoff_postal_code":"78205","dropoff_lat":29.4260,"dropoff_lng":-98.4861}', 'new address');
select t.ok((select status='draft' and current_quote_id is null from public.delivery_orders where id=(select v from ids where k='o1')),
  'price-affecting amendment requires re-quote');
select t.ok((select count(*) from public.order_events where order_id=(select v from ids where k='o1'))=6, 'every change recorded as an order event');
reset role;
select t.throws($$update public.order_events set reason='x'$$, 'append-only', 'order events are append-only');

-- non-viable quote cannot be confirmed (held for remediation)
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.quote((select v from ids where k='ms'), false);
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.transition_order(%L, 'confirmed')$$, (select v from ids where k='ms')), 'economic constraints', 'non-viable quote cannot be confirmed');
select t.throws(format($$select public.transition_order(%L, 'cancelled')$$, (select v from ids where k='ms')), 'reason required', 'cancellation requires reason');
select public.transition_order((select v from ids where k='ms'), 'cancelled', 'merchant changed mind');
reset role;

-- tenant isolation & customer B2C
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) from public.delivery_orders)=0 and (select count(*) from public.order_events)=0, 'other merchant sees no orders/events');
select t.throws(format($$select public.transition_order(%L, 'cancelled', 'sabotage')$$, (select v from ids where k='o1')), 'order not found', 'other merchant cannot transition');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids values ('c', public.create_customer_order(t.order_payload(), 'client-uuid-1'));
select t.ok(public.create_customer_order(t.order_payload(), 'client-uuid-1') = (select v from ids where k='c'), 'customer order idempotent');
select t.ok((select count(*) from public.delivery_orders)=1, 'customer sees only own orders');
select t.ok((select organization_id from public.delivery_orders)='10000000-0000-0000-0000-0000000000f0', 'B2C order owned by platform org');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok(exists(select 1 from public.delivery_orders where id=(select v from ids where k='ms')), 'ops sees submitted merchant orders');
select t.ok(not exists(select 1 from public.delivery_orders where id=(select v from ids where k='o1')), 'ops cannot see merchant drafts');
select t.ok(exists(select 1 from public.delivery_orders where id=(select v from ids where k='c')), 'ops sees platform-owned B2C orders');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) from public.delivery_orders)=0, 'courier in platform org cannot browse orders');
reset role;

-- recurring (idempotent per date)
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('rs', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'Weekday hospital run',
  t.order_payload() - 'merchant_reference', array[1,2,3,4,5], '09:00', '11:00', '2026-12-01', null, true));
select t.as_service();
select public.generate_recurring_orders('2026-12-16');
select public.generate_recurring_orders('2026-12-16');
select t.ok((select count(*) from public.delivery_orders where recurring_schedule_id=(select v from ids where k='rs'))=1, 'recurring generation idempotent per date');
select t.ok(public.generate_recurring_orders('2026-12-19')=0, 'no recurring orders on non-scheduled day');
select t.ok((select window_start from public.delivery_orders where recurring_schedule_id is not null)='2026-12-16 15:00:00+00', 'window localized to America/Chicago');

-- pricing policy invariants
select t.throws($$update public.pricing_policies set binding=true where kind='allocation_hypothesis'$$, 'allocation_hypothesis_never_binding', '70/18/12 hypothesis cannot be made binding');
select t.throws($$update public.pricing_policies set status='active' where kind='allocation_hypothesis'$$, 'allocation_hypothesis_never_binding', '70/18/12 hypothesis cannot be activated');
select t.throws($$update public.pricing_policies set params='{}' where version='pilot-pricing-v1'$$, 'append-only', 'policy params immutable once created');
select t.ok((public.active_policy('merchant_pricing')).version = 'pilot-pricing-v2'
        and (public.active_policy('courier_compensation')).version = 'pilot-courier-comp-v2', 'D-016: v2 policies active, exactly one per kind');
select t.ok((select status = 'draft' and not binding from public.pricing_policies where version = 'pilot-courier-comp-v3')
        and (select (p3.params - array['min_est_net_working_hourly_cents','attributable_return_bps','max_attributable_return_miles',
                                       'expected_wait_minutes_per_pickup','cancellation']) = p2.params
               from public.pricing_policies p3, public.pricing_policies p2 where p3.version = 'pilot-courier-comp-v3' and p2.version = 'pilot-courier-comp-v2'),
        'B74: v3 is a reviewable draft (activation awaits D-047) that keeps every v2 parameter unchanged');
select t.ok((select status from public.pricing_policies where version='pilot-pricing-v1') = 'retired', 'v1 retained as retired (historical quotes keep exact policy)');
select t.ok(((public.active_policy('courier_compensation')).params->>'min_est_net_hourly_cents')::int = 2000
        and ((public.active_policy('courier_compensation')).params->>'min_guaranteed_cents')::int = 700
        and ((public.active_policy('courier_compensation')).params->>'min_cents_per_total_mile')::int = 110, 'D-016: courier floors unchanged by v2');
select t.ok((public.active_policy('courier_compensation')).params->>'min_cents_per_total_mile'='110', 'active courier floors readable');
