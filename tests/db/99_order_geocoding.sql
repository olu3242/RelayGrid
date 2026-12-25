-- Address lookup results: server only, drafts only, and never over a coordinate a person entered.
\ir _helpers.sql
\ir _fixtures.sql
insert into public.delivery_orders (id, organization_id, requested_by, territory_id, pickup_address, dropoff_address, pickup_postal_code, dropoff_postal_code, dropoff_lat, dropoff_lng, status)
select 'a0000000-0000-0000-0000-000000000001', o.id, u.id, null, '1 A St', '2 B St', '78205', '78209', 29.5, -98.5, 'draft'
  from (select id from public.organizations where kind = 'merchant' order by id limit 1) o, (select id from auth.users order by id limit 1) u;
select t.ok(not has_function_privilege(r, 'public.fill_draft_coordinates(uuid,numeric,numeric,numeric,numeric,text)', 'execute'), 'geocoding: ' || r || ' cannot execute it')
  from unnest(array['anon','authenticated']) r;
select set_config('request.jwt.claim.sub', '', false);
select t.throws($$select public.fill_draft_coordinates('a0000000-0000-0000-0000-000000000001', 29.4, null, null, null, 'test')$$, 'go together', 'geocoding: half a coordinate is refused');
select t.throws($$select public.fill_draft_coordinates('a0000000-0000-0000-0000-000000000001', 129.4, -98, null, null, 'test')$$, 'out of range', 'geocoding: impossible coordinates are refused');
select public.fill_draft_coordinates('a0000000-0000-0000-0000-000000000001', 29.4, -98.4, 10, 10, 'test');
select t.ok((select pickup_lat = 29.4 and pickup_lng = -98.4 from public.delivery_orders where id = 'a0000000-0000-0000-0000-000000000001'), 'geocoding: missing coordinates are filled');
select t.ok((select dropoff_lat = 29.5 and dropoff_lng = -98.5 from public.delivery_orders where id = 'a0000000-0000-0000-0000-000000000001'), 'geocoding: entered coordinates are kept');
select t.ok((select after_data = '{"source":"test","pickup":true,"dropoff":false}'::jsonb from public.audit_events where action = 'order.located'), 'geocoding: audited with what was filled, without the location');
update public.delivery_orders set status = 'cancelled' where id = 'a0000000-0000-0000-0000-000000000001';
select t.throws($$select public.fill_draft_coordinates('a0000000-0000-0000-0000-000000000001', 1, 1, null, null, 'test')$$, 'only a draft', 'geocoding: only drafts');
