-- Photo proof at both ends: a photo can be made compulsory at pickup, and the recipient can see the one taken at their door. Both switches start off.
create function pg_temp.patch_photo(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

select pg_temp.patch_photo('public.set_switch(text,boolean,text)', $q$'merchant_signup','intake_limits')$q$, $q$'merchant_signup','intake_limits','pickup_photo','tracking_photo')$q$);
select pg_temp.patch_photo('public.control_status()', $q$'merchant_signup','intake_limits']) k)$q$, $q$'merchant_signup','intake_limits','pickup_photo','tracking_photo']) k)$q$);
select pg_temp.patch_photo('public.features_on()', $q$'live_progress','pickup_readiness']$q$, $q$'live_progress','pickup_readiness','pickup_photo']$q$);

-- with the switch on, a scan alone no longer lets a parcel leave the shop
select pg_temp.patch_photo('app_private.evidence_gaps(public.delivery_orders,text)', $q$e.kind in ('pickup_scan','pickup_photo')$q$,
  $q$(e.kind = 'pickup_photo' or (e.kind = 'pickup_scan' and not app_private.switch_on('pickup_photo')))$q$);
select pg_temp.patch_photo('app_private.evidence_gaps(public.delivery_orders,text)', $q$then 'pickup scan or photo' end$q$,
  $q$then case when app_private.switch_on('pickup_photo') then 'pickup photo' else 'pickup scan or photo' end end$q$);

-- the newest photo from the door, for a working tracking link of a finished delivery; never the pickup photo, which may show other people's parcels
create function app_private.door_photo(p_order uuid) returns public.evidence_objects
language sql stable security definer set search_path = '' as $$
  select e from public.evidence_objects e join public.custody_events c on c.order_id = e.order_id and c.storage_path = e.storage_path and c.kind = 'delivery_photo'
    join public.delivery_orders o on o.id = e.order_id
   where e.order_id = p_order and e.status = 'active' and e.content_type <> 'image/heic' and o.status in ('delivered','settlement_pending','settled','closed')
     and app_private.switch_on('tracking_photo')
   order by c.captured_at desc limit 1
$$;
revoke all on function app_private.door_photo(uuid) from public, anon, authenticated;

select pg_temp.patch_photo('public.get_tracking(text)', $q$'changed', exists$q$, $q$'photo', (app_private.door_photo(d.id)).id is not null,
    'changed', exists$q$);

create function public.tracking_photo(p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.evidence_objects;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  v := app_private.door_photo(app_private.tracking_order(p_token));
  if v.id is null then return null; end if;
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (v.id, null, 'view', '{"via": "tracking_link"}');
  return jsonb_build_object('path', v.storage_path, 'content_type', v.content_type);
end; $$;
revoke all on function public.tracking_photo(text) from public, anon, authenticated;
grant execute on function public.tracking_photo(text) to service_role;
