-- B69 seven-day rehearsal finding: a route that finishes after its reserved window had its reservation stretched to the
-- finish time. When the same courier already held the next window, the stretch violated the courier/time exclusion and the
-- statement that completed the route failed: the courier's final delivery scan (order trigger) or a return/recovery (B27).
-- Completion is shared by both paths (app_private.maybe_complete_route), so the fix is made there once: the overrun is
-- recorded up to the next commitment and disclosed as route.overran, instead of failing the courier's action.
create or replace function app_private.maybe_complete_route(p_route uuid) returns boolean
language plpgsql security definer set search_path = '' as $fn$
declare v_res public.capacity_reservations; v_next timestamptz; v_end timestamptz;
begin
  if p_route is null then return false; end if;
  if exists (select 1 from public.delivery_orders o where o.route_id = p_route
             and o.status not in ('delivered','settlement_pending','settled','closed','cancelled','returned')) then
    return false;
  end if;
  update public.routes set status = 'completed' where id = p_route and status = 'in_progress';
  if not found then return false; end if;
  -- release the courier at completion time (a route finished before its planned start leaves no reservation there)
  delete from public.capacity_reservations where route_id = p_route and lower(during) >= now();
  select * into v_res from public.capacity_reservations where route_id = p_route;
  if found then
    select min(lower(c.during)) into v_next from public.capacity_reservations c
     where c.courier_user_id = v_res.courier_user_id and c.route_id <> p_route and lower(c.during) > lower(v_res.during);
    v_end := least(now(), coalesce(v_next, now()));
    if v_end <= lower(v_res.during) then v_end := lower(v_res.during) + interval '1 second'; end if;
    if v_next is not null and v_end < now() then
      perform app_private.emit('route.overran', null, p_route::text, jsonb_build_object(
        'courier', v_res.courier_user_id, 'reserved_until', upper(v_res.during), 'finished_at', now(), 'next_commitment', v_next));
    end if;
    update public.capacity_reservations set during = tstzrange(lower(during), v_end) where id = v_res.id;
  end if;
  perform app_private.emit('route.completed', null, p_route::text, '{}'::jsonb);
  return true;
end; $fn$;
revoke all on function app_private.maybe_complete_route(uuid) from public;
