-- Merchants type addresses, not coordinates. The server looks an address up (outside any transaction) and stores the result
-- here before pricing. Only a draft's missing coordinates are filled: a value someone entered is never overwritten.
create function public.fill_draft_coordinates(p_order uuid, p_pickup_lat numeric, p_pickup_lng numeric, p_dropoff_lat numeric, p_dropoff_lng numeric, p_source text)
returns void language plpgsql security definer set search_path = '' as $$
declare v public.delivery_orders;
begin
  perform app_private.require((select auth.uid()) is null, 'coordinates are recorded by the server only', '42501');
  perform app_private.require(length(trim(coalesce(p_source, ''))) between 3 and 120, 'source required', '22023');
  perform app_private.require((p_pickup_lat is null) = (p_pickup_lng is null) and (p_dropoff_lat is null) = (p_dropoff_lng is null), 'latitude and longitude go together', '22023');
  perform app_private.require(coalesce(abs(p_pickup_lat), 0) <= 90 and coalesce(abs(p_dropoff_lat), 0) <= 90 and coalesce(abs(p_pickup_lng), 0) <= 180
    and coalesce(abs(p_dropoff_lng), 0) <= 180, 'coordinates out of range', '22023');
  select * into v from public.delivery_orders where id = p_order for update;
  perform app_private.require(found, 'order not found', 'P0002');
  perform app_private.require(v.status = 'draft', 'only a draft order can be located', '22023');
  update public.delivery_orders set
    pickup_lat  = case when v.pickup_lat is null or v.pickup_lng is null then coalesce(p_pickup_lat, v.pickup_lat) else v.pickup_lat end,
    pickup_lng  = case when v.pickup_lat is null or v.pickup_lng is null then coalesce(p_pickup_lng, v.pickup_lng) else v.pickup_lng end,
    dropoff_lat = case when v.dropoff_lat is null or v.dropoff_lng is null then coalesce(p_dropoff_lat, v.dropoff_lat) else v.dropoff_lat end,
    dropoff_lng = case when v.dropoff_lat is null or v.dropoff_lng is null then coalesce(p_dropoff_lng, v.dropoff_lng) else v.dropoff_lng end
  where id = p_order;
  perform app_private.audit(v.organization_id, 'order.located', 'delivery_order', p_order::text, null,
    jsonb_build_object('source', p_source, 'pickup', p_pickup_lat is not null and v.pickup_lat is null, 'dropoff', p_dropoff_lat is not null and v.dropoff_lat is null));
end; $$;
revoke all on function public.fill_draft_coordinates(uuid, numeric, numeric, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.fill_draft_coordinates(uuid, numeric, numeric, numeric, numeric, text) to service_role;
