-- Parcel labels: who makes and reads them, what each scan means, and what the switch asks for.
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
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref) || jsonb_build_object('window_start', s, 'window_end', e), 'photo-key-' || ref);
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

create function t.labels(o uuid[]) returns text language sql as $$ select string_agg(code, ',') from public.issue_labels(o) $$;
create function t.scan(l text, id text, st text default null) returns jsonb language sql as $$ select public.record_label_scan(l, id, st) $$;
grant execute on all functions in schema t to public;
select t.ready('LAB-1') o1 \gset
select t.ready('LAB-2') o2 \gset
select t.priced('LAB-3') o3 \gset
update public.delivery_orders set package_count = 2 where id = :'o1';

-- who can make and read a label
select t.as_user(:'DISP');
select t.labels(array[:'o1', :'o2', :'o3']::uuid[]) codes \gset
select t.ok((select count(*) = 2 from public.order_labels where order_id in (:'o1', :'o2', :'o3')), 'label: made for confirmed orders, not for a quote');
select code c1 from public.order_labels where order_id = :'o1' \gset
select code c2 from public.order_labels where order_id = :'o2' \gset
select t.ok(:'c1' ~ '^ZL[2-9A-HJKMNP-Z]{10}$' and :'c1' <> :'c2', 'label: codes are random and have no look-alike signs');
select t.ok((select code = :'c1' from public.issue_labels(array[:'o1']::uuid[])), 'label: printed again, the code stays');
select t.throws($$insert into public.order_labels (order_id, code) select id, 'ZL2222222222' from public.delivery_orders limit 1$$, 'permission denied', 'label: nobody writes one directly');
select t.throws($$select public.issue_labels('{}')$$, 'up to 50', 'label: an empty list is refused');
select t.as_user(:'PEARL');
select t.ok((select count(*) = 0 from public.order_labels) and (select count(*) = 0 from public.issue_labels(array[:'o1']::uuid[])), 'label: another business sees none');

select t.as_service();
select t.assign(t.plan(array[:'o1', :'o2']::uuid[]), :'EVE') r \gset
select t.as_user(:'EVE');
select t.ok((select count(*) = 0 from public.order_labels) and (select count(*) = 0 from public.issue_labels(array[:'o1']::uuid[])), 'label: a courier cannot look a code up, only read it from the parcel');
select t.ok((select fingerprint = encode(sha256(convert_to(:'c1', 'UTF8')), 'hex') and packages = 2 and pickup = '{}' from public.my_route_labels() where order_id = :'o1'), 'label: the phone gets a fingerprint and the number of parcels');

-- scanning
select t.ok(t.scan('https://x.test/app/courier?scan=' || :'c1' || '-1', 'lab-scan-1') @> '{"stage":"pickup","package":1,"packages":2,"scanned":1}', 'scan: the address in the picture works, and it is a pickup');
select t.ok(t.scan(lower(:'c1') || '-1', 'lab-scan-2')->>'scanned' = '1' and (select count(*) = 1 from public.custody_events where order_id = :'o1'), 'scan: the same parcel twice counts once');
select t.throws(format('select t.scan(%L, %L)', :'c1' || '-3', 'lab-scan-3'), 'out of date', 'scan: no third parcel of two');
select t.throws($$select t.scan('5901234123457', 'lab-scan-4')$$, 'not one of our labels', 'scan: another barcode is refused');
select t.throws($$select t.scan('ZL2222222222-1', 'lab-scan-5')$$, 'not on your route', 'scan: an unknown code is refused');
select t.throws(format('select t.scan(%L, %L, %L)', :'c1' || '-1', 'lab-scan-6', 'dropoff'), 'not waiting for a drop-off', 'scan: not a drop-off before it was picked up');
select t.as_user(:'EZRA');
select t.throws(format('select t.scan(%L, %L)', :'c1' || '-1', 'lab-scan-7'), 'not on your route', 'scan: another courier gets the same answer as for an unknown code');

-- switch off: one scan is enough, as before
select t.as_user(:'EVE'); select public.transition_order(:'o1', 'arrived_pickup'); select public.transition_order(:'o2', 'arrived_pickup');
select t.scan(:'c2' || '-1', 'lab-scan-8');
select public.transition_order(:'o2', 'picked_up');
select t.ok(t.st(:'o2') = 'picked_up', 'switch off: a scan lets a parcel leave, as any scan does');
select t.on('label_scan');
select t.as_user(:'EVE');
select t.throws(format('select public.transition_order(%L, %L)', :'o1', 'picked_up'), '1 of 2 parcels scanned', 'switch on: every parcel is scanned at pickup');
select t.scan(:'c1' || '-2', 'lab-scan-9');
select public.transition_order(:'o1', 'picked_up'); select public.transition_order(:'o1', 'in_transit'); select public.transition_order(:'o1', 'arrived_dropoff');
select t.ok(t.scan(:'c1' || '-1', 'lab-scan-10') @> '{"stage":"dropoff","scanned":1}', 'scan: the same label is now a drop-off');
select t.ok(t.scan(:'c1' || '-1', 'lab-scan-9') @> '{"stage":"pickup","package":2}', 'scan: sent twice by the phone, the first answer stands');
select public.record_custody_event(:'o1', 'delivery_photo', 'lab-photo-1', repeat('a', 64), 'evidence/10000000-0000-0000-0000-00000000000a/' || :'o1' || '/p.jpg', '{}', null, null, now());
select t.throws(format('select public.transition_order(%L, %L)', :'o1', 'delivered'), '1 of 2 parcels scanned', 'switch on: every parcel is scanned at the door');
select public.record_custody_event(:'o1', 'label_problem', 'lab-prob-1', null, null, '{"stage":"pickup"}', null, null, now());
select t.throws(format('select public.transition_order(%L, %L)', :'o1', 'delivered'), '1 of 2 parcels scanned', 'label problem: one from the shop does not count at the door');
select public.record_custody_event(:'o1', 'label_problem', 'lab-prob-2', null, null, '{"stage":"dropoff","note":"wet"}', null, null, now());
select public.transition_order(:'o1', 'delivered');
select t.ok(t.st(:'o1') = 'delivered', 'label problem: a photo and the courier''s word let it through');

-- an order without a label is never held up, and a photo alone does not hide a missing scan
select t.as_service();
select t.ready('LAB-4') o4 \gset
select t.ready('LAB-5') o5 \gset
select t.as_user(:'DISP'); select count(*) from public.issue_labels(array[:'o5']::uuid[]);
select t.as_service(); select t.assign(t.plan(array[:'o4', :'o5']::uuid[], '2 hours'), :'EZRA');
select t.go(:'EZRA', :'o4', 'arrived_pickup', 'picked_up', 'in_transit', 'arrived_dropoff', 'delivered');
select t.ok(t.st(:'o4') = 'delivered', 'switch on: no label, no scan asked');
select t.as_user(:'EZRA'); select public.transition_order(:'o5', 'arrived_pickup');
select public.record_custody_event(:'o5', 'pickup_photo', 'lab-photo-5', repeat('b', 64), 'evidence/10000000-0000-0000-0000-00000000000a/' || :'o5' || '/p.jpg', '{}', null, null, now());
select t.throws(format('select public.transition_order(%L, %L)', :'o5', 'picked_up'), '0 of 1 parcels scanned', 'switch on: a photo alone is not a scan');
select t.as_user(:'DISP');
select t.ok((select count(*) = 1 from public.issue_labels(array[:'o1']::uuid[])), 'label: of a delivered order it can be printed again');
