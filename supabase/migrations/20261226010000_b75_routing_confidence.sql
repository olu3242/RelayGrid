-- B75 (L2/L28): routing-confidence hold. An offer is a pay promise computed on a distance basis; when that basis
-- cannot be trusted (no estimate, an uncertainty band wider than policy, or a stale measurement) the route is held
-- rather than offered. Holding never lowers pay, never changes the pay basis (record_route_quality only grows it) and
-- adds no provider cost: refreshing a stale estimate re-runs the configured adapter (OSRM_URL if set, else approximate).
--
-- Routes with no quality record use the DB approximate basis (haversine x detour, the ±25% APPROXIMATE band) and are
-- not held: that is the pre-B75 basis every existing route and test relies on, and its band is within policy.

insert into app_private.settings (key, value) values
  ('routing_confidence', '{"max_uncertainty_pct":35,"max_age_minutes":180,"approximate_default_uncertainty_pct":25,
     "hold_simulated_in_live_dispatch":true}')
on conflict (key) do nothing;

create or replace function app_private.routing_confidence(p_route uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_r public.routes; v_cfg jsonb := coalesce(app_private.setting('routing_confidence'), '{}');
        v_max numeric := coalesce((v_cfg->>'max_uncertainty_pct')::numeric, 35);
        v_age_max int := coalesce((v_cfg->>'max_age_minutes')::int, 180);
        v_recorded boolean; v_unc numeric; v_at timestamptz; v_age numeric; v_reasons text[] := '{}'; v_stale boolean := false;
begin
  select * into v_r from public.routes where id = p_route;
  if not found then return jsonb_build_object('status', 'hold', 'reasons', jsonb_build_array('route not found')); end if;
  v_recorded := v_r.quality_detail ? 'computed_at';
  v_unc := case when v_r.route_quality = 'UNAVAILABLE' then 100
                when v_recorded then coalesce(nullif(v_r.quality_detail->>'uncertainty_pct','')::numeric, 100)
                else coalesce((v_cfg->>'approximate_default_uncertainty_pct')::numeric, 25) end;
  if v_recorded then
    v_at := nullif(v_r.quality_detail->>'computed_at','')::timestamptz;
    v_age := round(extract(epoch from (now() - v_at)) / 60.0, 1);
  end if;
  if v_r.route_quality = 'UNAVAILABLE' then
    v_reasons := v_reasons || 'distance unavailable: the pay basis cannot be protected'::text;
  end if;
  if v_unc > v_max and v_r.route_quality <> 'UNAVAILABLE' then
    v_reasons := v_reasons || format('distance uncertainty %s%% exceeds the %s%% limit', v_unc, v_max);
  end if;
  if v_recorded and (v_at is null or v_age > v_age_max) then
    v_stale := true;
    v_reasons := v_reasons || format('routing estimate is stale (%s min old, limit %s min)', coalesce(v_age::text, 'unknown'), v_age_max);
  end if;
  if v_r.route_quality = 'SIMULATED' and coalesce((v_cfg->>'hold_simulated_in_live_dispatch')::boolean, true)
     and app_private.setting('dispatch_mode') = '"live"' then
    v_reasons := v_reasons || 'simulated distances are not a pay basis in live dispatch'::text;
  end if;
  return jsonb_build_object(
    'status', case when cardinality(v_reasons) = 0 then 'ok' else 'hold' end,
    'reasons', to_jsonb(v_reasons), 'stale', v_stale, 'recorded', v_recorded,
    'quality', v_r.route_quality, 'source', coalesce(v_r.quality_detail->>'source', 'db_approximate'),
    'computed_at', v_at, 'age_minutes', v_age, 'uncertainty_pct', v_unc, 'max_uncertainty_pct', v_max, 'max_age_minutes', v_age_max,
    'pay_basis_miles', v_r.total_miles,
    'pay_basis_upper_miles', round(v_r.total_miles * (1 + least(v_unc, 100) / 100.0), 2),
    'basis_rule', 'pay basis = max(approximate, measured); never reduced; held when uncertainty, staleness or absence prevents protection');
end; $$;
revoke all on function app_private.routing_confidence(uuid) from public, anon;

create or replace function public.routing_confidence(p_route uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']),
    'operations only');
  return app_private.routing_confidence(p_route);
end; $$;
revoke all on function public.routing_confidence(uuid) from public, anon;
grant execute on function public.routing_confidence(uuid) to authenticated, service_role;

-- Enforcement sits on the table, so every offer path (ops UI, capacity engine, RELAY re-rank) is covered.
create or replace function app_private.route_offers_routing_gate() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  if new.status <> 'open' then return new; end if;
  v := app_private.routing_confidence(new.route_id);
  if v->>'status' = 'hold' then
    raise exception 'routing confidence hold: %', (select string_agg(x, '; ') from jsonb_array_elements_text(v->'reasons') x)
      using errcode = 'P0001', detail = v::text;
  end if;
  return new;
end; $$;
create trigger route_offers_routing_gate before insert on public.route_offers
  for each row execute function app_private.route_offers_routing_gate();

-- Recording a hold: audited and emitted at most once per route per hour (the route stays planned; nothing is offered).
create or replace function public.report_routing_hold(p_route uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  v := app_private.routing_confidence(p_route);
  if v->>'status' <> 'hold' then return v || jsonb_build_object('reported', false); end if;
  if exists (select 1 from app_private.outbox o where o.topic = 'route.routing_hold' and o.aggregate_id = p_route::text
              and o.created_at > now() - interval '1 hour') then
    return v || jsonb_build_object('reported', false, 'deduplicated', true);
  end if;
  perform app_private.audit(null, 'route.routing_hold', 'route', p_route::text, null, v);
  perform app_private.emit('route.routing_hold', null, p_route::text, v);
  return v || jsonb_build_object('reported', true);
end; $$;
revoke all on function public.report_routing_hold(uuid) from public, anon, authenticated;
grant execute on function public.report_routing_hold(uuid) to service_role;  -- server-side dispatch only (dispatchRoute, capacity engine)
