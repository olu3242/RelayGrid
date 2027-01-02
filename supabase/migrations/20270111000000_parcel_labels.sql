-- Parcel labels: one code per order, printed by the sender, scanned by the courier at pickup and again at drop-off. Scanning is offered to everyone;
-- making it compulsory is a switch that starts off.
create function pg_temp.patch_label(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

select pg_temp.patch_label('public.set_switch(text,boolean,text)', $q$'tracking_photo','report_feed',$q$, $q$'tracking_photo','report_feed','label_scan',$q$);
select pg_temp.patch_label('public.control_status()', $q$'tracking_photo','report_feed',$q$, $q$'tracking_photo','report_feed','label_scan',$q$);
select pg_temp.patch_label('public.features_on()', $q$'pickup_photo','report_feed',$q$, $q$'pickup_photo','report_feed','label_scan',$q$);

alter table public.custody_events drop constraint custody_events_kind_check;
alter table public.custody_events add constraint custody_events_kind_check check (kind in ('pickup_scan','pickup_photo','delivery_photo',
  'signature','pin_verified','recipient_confirmed','failed_attempt_photo','location_ping','package_condition','return_handoff','dropoff_scan','label_problem'));

-- The code is random, so it shows that somebody had the label in front of them. A courier cannot read it here, only on the parcel.
create table public.order_labels (
  order_id uuid primary key references public.delivery_orders(id) on delete cascade, code text not null unique check (code ~ '^ZL[2-9A-HJKMNP-Z]{10}$'),
  created_by uuid references auth.users(id) on delete set null, created_at timestamptz not null default now());
create index order_labels_created_by_idx on public.order_labels(created_by);
alter table public.order_labels enable row level security;
revoke all on public.order_labels from anon, authenticated;
grant select on public.order_labels to authenticated;
create policy order_labels_read on public.order_labels for select to authenticated using (
  exists (select 1 from public.delivery_orders o where o.id = order_id and app_private.order_actor_scopes(o) && array['merchant','customer','ops']));

create function app_private.new_label_code() returns text language sql volatile set search_path = '' as $$
  select 'ZL' || string_agg(substr('23456789ABCDEFGHJKMNPQRSTVWXYZ', 1 + get_byte(b, i) % 30, 1), '' order by i) from (select sha256(uuid_send(gen_random_uuid())) b) r, generate_series(0, 9) i $$;

-- The labels of these orders, made on first use. A label can be printed again at any time, but not made once the parcel has left the shop.
create function public.issue_labels(p_orders uuid[]) returns table (order_id uuid, code text) language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(cardinality(p_orders) between 1 and 50, 'choose up to 50 orders', '22023');
  insert into public.order_labels (order_id, code, created_by)
    select o.id, app_private.new_label_code(), (select auth.uid()) from public.delivery_orders o
     where o.id = any(p_orders) and o.status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup') and app_private.order_actor_scopes(o) && array['merchant','customer','ops']
  on conflict on constraint order_labels_pkey do nothing;
  return query select l.order_id, l.code from public.order_labels l join public.delivery_orders o on o.id = l.order_id where l.order_id = any(p_orders) and app_private.order_actor_scopes(o) && array['merchant','customer','ops'];
end; $$;

create function app_private.scanned_packages(p_order uuid, p_kind text) returns int[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct (e.payload->>'package')::int), '{}') from public.custody_events e join public.order_labels l on l.order_id = e.order_id
   where e.order_id = p_order and e.kind = p_kind and e.payload->>'label' = l.code and e.payload->>'package' ~ '^[0-9]{1,2}$' $$;

-- What is scanned so far, per order on the courier's open routes. The phone gets a fingerprint of the code, to recognise a parcel without signal.
create function public.my_route_labels() returns table (order_id uuid, fingerprint text, packages int, pickup int[], dropoff int[]) language sql stable security definer set search_path = '' as $$
  select o.id, encode(sha256(convert_to(l.code, 'UTF8')), 'hex'), o.package_count, app_private.scanned_packages(o.id, 'pickup_scan'), app_private.scanned_packages(o.id, 'dropoff_scan')
    from public.routes r join public.delivery_orders o on o.route_id = r.id join public.order_labels l on l.order_id = o.id
   where r.courier_user_id = (select auth.uid()) and r.status in ('assigned','in_progress') $$;

-- One scan of one parcel. Finds the order on the courier's own routes; the order's status says whether this is the pickup or the drop-off.
create function public.record_label_scan(p_label text, p_client_event_id text, p_stage text default null, p_lat numeric default null, p_lng numeric default null, p_captured_at timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v text[] := regexp_match(upper(p_label), '(ZL[2-9A-HJKMNP-Z]{10})-([0-9]{1,2})(?![0-9])'); o public.delivery_orders; v_n int; v_stage text; v_kind text; v_done int[]; v_old public.custody_events;
begin
  select * into v_old from public.custody_events where courier_user_id = (select auth.uid()) and client_event_id = p_client_event_id;
  if found then return jsonb_build_object('order_id', v_old.order_id, 'stage', replace(v_old.kind, '_scan', ''), 'package', (v_old.payload->>'package')::int); end if;     -- sent twice by the phone
  perform app_private.require(v is not null, 'this is not one of our labels', '22023');
  select d.* into o from public.order_labels l join public.delivery_orders d on d.id = l.order_id where l.code = v[1];
  perform app_private.require(found and 'courier' = any(app_private.order_actor_scopes(o)), 'this parcel is not on your route: leave it where it is', '22023');
  v_n := v[2]::int;
  perform app_private.require(v_n between 1 and o.package_count, 'this label is out of date: ask for a new one', '22023');
  v_stage := case when o.status in ('assigned','arrived_pickup') then 'pickup' when o.status in ('picked_up','in_transit','arrived_dropoff') then 'dropoff' end;
  perform app_private.require(v_stage is not null and coalesce(p_stage, v_stage) = v_stage, 'this parcel is not waiting for a ' || case p_stage when 'pickup' then 'pickup' when 'dropoff' then 'drop-off' else 'new' end || ' scan', '22023');
  v_kind := v_stage || '_scan';
  if not v_n = any(app_private.scanned_packages(o.id, v_kind)) then
    perform public.record_custody_event(o.id, v_kind, p_client_event_id, null, null, jsonb_build_object('label', v[1], 'package', v_n), p_lat, p_lng, p_captured_at);
  end if;
  v_done := app_private.scanned_packages(o.id, v_kind);
  return jsonb_build_object('order_id', o.id, 'reference', o.merchant_reference, 'stage', v_stage, 'package', v_n, 'packages', o.package_count, 'scanned', cardinality(v_done));
end; $$;

-- With the switch on: an order that has labels leaves the shop only when each was scanned, and what was scanned there is scanned again at the door.
-- A label that cannot be read must not strand a parcel: a photo and the courier's word do instead, and both stay in the order's history.
create function app_private.label_gap(p_order public.delivery_orders, p_stage text) returns text language sql stable security definer set search_path = '' as $$
  select case when app_private.switch_on('label_scan') and need.n > done.n
      and not (exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'label_problem' and e.payload->>'stage' = p_stage)
               and exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = case p_stage when 'pickup' then 'pickup_photo' else 'delivery_photo' end))
    then format('label scan (%s of %s parcels scanned)', done.n, need.n) end
  from (select case when p_stage = 'pickup' then (select p_order.package_count from public.order_labels l where l.order_id = p_order.id) else cardinality(app_private.scanned_packages(p_order.id, 'pickup_scan')) end n) need,
       (select cardinality(app_private.scanned_packages(p_order.id, case p_stage when 'pickup' then 'pickup_scan' else 'dropoff_scan' end)) n) done $$;
select pg_temp.patch_label('app_private.evidence_gaps(public.delivery_orders,text)', $q$else 'pickup scan or photo' end end]$q$, $q$else 'pickup scan or photo' end end,
      app_private.label_gap(p_order, 'pickup')]$q$);
select pg_temp.patch_label('app_private.evidence_gaps(public.delivery_orders,text)', $q$then 'recipient PIN' end]$q$, $q$then 'recipient PIN' end,
      app_private.label_gap(p_order, 'dropoff')]$q$);

revoke all on function app_private.new_label_code(), app_private.scanned_packages(uuid,text), app_private.label_gap(public.delivery_orders,text) from public, anon, authenticated;
revoke all on function public.issue_labels(uuid[]), public.my_route_labels(), public.record_label_scan(text,text,text,numeric,numeric,timestamptz) from public, anon;
grant execute on function public.issue_labels(uuid[]), public.my_route_labels(), public.record_label_scan(text,text,text,numeric,numeric,timestamptz) to authenticated, service_role;
