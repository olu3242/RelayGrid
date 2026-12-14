-- Dispatch candidate feed for the RELAY planner (TS rankCouriers). Hard eligibility comes from the same
-- app_private.courier_ineligibility used by create_route_offer, so ranking and enforcement never disagree.
-- Deliberately excludes offer-rejection history (couriers are not penalized for declining).
create or replace function public.courier_candidates(p_route uuid)
returns table (user_id uuid, ineligibility text[], home_lat numeric, home_lng numeric, service_radius_miles numeric,
               capacity_parcels int, max_weight_grams int, vehicle_cost_cents_per_mile int, available boolean,
               assignments_today int, is_founder boolean)
language plpgsql stable security definer set search_path = '' as $$
declare r public.routes;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  select * into r from public.routes where id = p_route;
  perform app_private.require(found, 'route not found', '22023');
  return query
  select cp.user_id, app_private.courier_ineligibility(cp.user_id, r.planned_start), cp.home_lat, cp.home_lng, cp.service_radius_miles::numeric,
         cp.capacity_parcels, cp.max_weight_grams, cp.vehicle_cost_cents_per_mile,
         exists (select 1 from public.courier_availability a where a.courier_user_id = cp.user_id
                   and a.during @> tstzrange(r.planned_start, r.planned_start + make_interval(mins => r.est_minutes), '[]')),
         (select count(*)::int from public.routes x where x.courier_user_id = cp.user_id
            and x.planned_start >= date_trunc('day', r.planned_start) and x.planned_start < date_trunc('day', r.planned_start) + interval '1 day'),
         cp.is_founder
    from public.courier_profiles cp
   where cp.status in ('onboarding','active')
   order by cp.user_id;
end; $$;
revoke all on function public.courier_candidates(uuid) from public, anon;
grant execute on function public.courier_candidates(uuid) to authenticated, service_role;
