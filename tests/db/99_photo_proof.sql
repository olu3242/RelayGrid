-- Photo proof: both switches off change nothing; on, a pickup needs a photo and the tracking link shows the door photo only.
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

\set P '''evidence/10000000-0000-0000-0000-00000000000a/'''
select t.ready('F1') as f1, t.ready('F2') as f2 \gset
select t.plan(array[:'f1', :'f2']::uuid[]) as r1 \gset
select t.assign(:'r1', :'EVE');
select t.ok(not app_private.switch_on('pickup_photo') and not app_private.switch_on('tracking_photo'), 'photo: both switches are off after the migration');

select t.go(:'EVE', :'f1', 'arrived_pickup', 'picked_up');
select t.ok(t.st(:'f1') = 'picked_up', 'photo: while it is off a scan is still enough');
select t.on('pickup_photo');
select t.as_user(:'EVE'); select t.ok((public.features_on()->>'pickup_photo')::boolean, 'photo: the courier''s screen knows'); select t.as_service();
select t.go(:'EVE', :'f2', 'arrived_pickup');
select t.throws(format('select t.go(%L, %L, ''picked_up'')', :'EVE', :'f2'), 'pickup photo', 'photo: when it is on a scan alone does not let a parcel leave');
select t.as_user(:'EVE');
select public.register_evidence_object(:'f2', :P || :'f2' || '/shop.jpg', repeat('b', 64), 'image/jpeg', 100, 'local');
select public.record_custody_event(:'f2', 'pickup_photo', 'shop-photo-f2', repeat('b', 64), :P || :'f2' || '/shop.jpg', '{}', null, null, now());
select public.transition_order(:'f2', 'picked_up'); select t.as_service();
select t.ok(t.st(:'f2') = 'picked_up', 'photo: the photo does, without a scan');

select t.as_user(:'DISP'); select public.create_tracking_link(:'f2') as tok \gset
select t.on('tracking_photo');
select t.ok(public.get_tracking(:'tok')->>'photo' = 'false' and public.tracking_photo(:'tok') is null, 'photo: the pickup photo is never shown to the recipient');
select t.as_user(:'EVE');
select public.register_evidence_object(:'f2', :P || :'f2' || '/p.jpg', repeat('a', 64), 'image/jpeg', 100, 'local'); select t.as_service();
select t.go(:'EVE', :'f2', 'in_transit', 'arrived_dropoff');
select t.ok(public.tracking_photo(:'tok') is null, 'photo: nothing before the delivery is done');
select t.go(:'EVE', :'f2', 'delivered');
select t.as_user(:'EVE');
select public.register_evidence_object(:'f2', :P || :'f2' || '/later.heic', repeat('c', 64), 'image/heic', 100, 'local');
select public.record_custody_event(:'f2', 'delivery_photo', 'heic-photo-f2', repeat('c', 64), :P || :'f2' || '/later.heic', '{}', null, null, now() + interval '1 minute'); select t.as_service();
select t.ok(public.get_tracking(:'tok')->>'photo' = 'true' and public.get_tracking(:'tok')::text not like '%evidence/%', 'photo: the page learns that there is one, not where it is');
select t.ok(public.tracking_photo(:'tok')->>'path' = :P || :'f2' || '/p.jpg', 'photo: the door photo is served, not a later one in a format browsers cannot show');
select t.ok((select count(*) = 1 from public.evidence_access_log where detail->>'via' = 'tracking_link'), 'photo: each view is logged');
select t.ok(public.tracking_photo('nope') is null and public.tracking_photo(null) is null, 'photo: an unknown link gets nothing');
select t.as_user(:'EVE'); select t.throws(format('select public.tracking_photo(%L)', :'tok'), 'permission denied', 'photo: only the server may ask'); select t.as_service();
select t.ok(not has_function_privilege('anon', 'public.tracking_photo(text)', 'execute'), 'photo: nor a visitor directly');
update app_private.tracking_links set revoked_at = now() where order_id = :'f2';
select t.ok(public.tracking_photo(:'tok') is null, 'photo: a withdrawn link shows nothing');
update app_private.tracking_links set revoked_at = null where order_id = :'f2';
select t.on('tracking_photo', false);
select t.ok(public.get_tracking(:'tok')->>'photo' = 'false' and public.tracking_photo(:'tok') is null, 'photo: off again, gone at once');
