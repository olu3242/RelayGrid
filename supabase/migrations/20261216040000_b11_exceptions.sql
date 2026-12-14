-- B11: exception management. Event-driven auto-opening from order events, severity SLAs, ownership,
-- bounded recovery attempts with escalation, root-cause classification and resolution evidence.

create table public.exceptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  order_id uuid references public.delivery_orders(id) on delete cascade,
  route_id uuid references public.routes(id),
  kind text not null check (kind in ('merchant_not_ready','courier_cancellation','courier_no_show','recipient_unavailable',
    'incorrect_address','vehicle_breakdown','missing_package','damaged_package','late_delivery','failed_proof','duplicate_order',
    'incomplete_payment','failed_settlement','integration_outage','service_disruption','delivery_failed','dispute')),
  severity text not null check (severity in ('sev1','sev2','sev3','sev4')),
  status text not null default 'open' check (status in ('open','acknowledged','resolved','closed')),
  source text not null check (source in ('system','courier','merchant','customer','ops','agent')),
  description text not null check (length(description) between 3 and 2000),
  owner_user_id uuid references auth.users(id), opened_by uuid,
  due_at timestamptz not null,
  recommended_actions jsonb not null default '[]',
  recovery_log jsonb not null default '[]',
  retry_count int not null default 0, max_retries int not null default 3 check (max_retries between 0 and 10),
  root_cause text check (root_cause in ('merchant_process','courier_reliability','customer_unavailable','address_data','vehicle',
    'packaging','platform_defect','third_party','weather','demand_spike','policy','unknown')),
  resolution text, resolution_evidence jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), resolved_at timestamptz,
  check (status not in ('resolved','closed') or (root_cause is not null and resolution is not null))
);
create unique index exceptions_one_active_per_order_kind on public.exceptions(order_id, kind) where status in ('open','acknowledged');
create index exceptions_queue_idx on public.exceptions(status, severity, due_at);
create trigger exceptions_touch before update on public.exceptions for each row execute function app_private.touch_updated_at();
alter table public.exceptions enable row level security;
revoke all on public.exceptions from anon, authenticated;
grant select on public.exceptions to authenticated;
create policy exceptions_ops_read on public.exceptions for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy exceptions_merchant_read on public.exceptions for select to authenticated
  using (app_private.has_org_role(exceptions.organization_id, array['owner','admin','dispatcher']));
create policy exceptions_courier_read on public.exceptions for select to authenticated
  using (exceptions.opened_by = (select auth.uid())
         or exists (select 1 from public.routes r where r.id = exceptions.route_id and r.courier_user_id = (select auth.uid())));
create policy exceptions_customer_read on public.exceptions for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = exceptions.order_id and o.customer_user_id = (select auth.uid())));

create or replace function app_private.exception_default_severity(p_kind text) returns text language sql immutable set search_path = '' as $$
  select case
    when p_kind in ('service_disruption','missing_package') then 'sev1'
    when p_kind in ('courier_cancellation','courier_no_show','vehicle_breakdown','damaged_package','failed_proof','integration_outage',
                    'failed_settlement','delivery_failed') then 'sev2'
    when p_kind in ('duplicate_order') then 'sev4' else 'sev3' end
$$;
create or replace function app_private.sla(p_sev text) returns interval language sql immutable set search_path = '' as $$
  select case p_sev when 'sev1' then interval '1 hour' when 'sev2' then interval '4 hours' when 'sev3' then interval '24 hours' else interval '72 hours' end
$$;

create or replace function app_private.open_exception_core(p_org uuid, p_order uuid, p_route uuid, p_kind text, p_sev text,
  p_source text, p_description text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_sev text := coalesce(p_sev, app_private.exception_default_severity(p_kind));
begin
  insert into public.exceptions (organization_id, order_id, route_id, kind, severity, source, description, opened_by, due_at)
  values (p_org, p_order, p_route, p_kind, v_sev, p_source, p_description, app_private.actor_id(), now() + app_private.sla(v_sev))
  on conflict (order_id, kind) where status in ('open','acknowledged') do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.exceptions where order_id = p_order and kind = p_kind and status in ('open','acknowledged');
  else
    perform app_private.emit('exception.opened', p_org, v_id::text, jsonb_build_object('kind', p_kind, 'severity', v_sev, 'order', p_order));
  end if;
  return v_id;
end; $$;
revoke all on function app_private.open_exception_core(uuid, uuid, uuid, text, text, text, text) from public;

-- Event-driven: order events open exceptions automatically.
create or replace function app_private.exceptions_from_order_events() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_kind text; v_route uuid;
begin
  v_kind := case
    when new.event = 'courier_cancelled' then 'courier_cancellation'
    when new.to_status = 'on_hold' and new.from_status = 'arrived_pickup' then 'merchant_not_ready'
    when new.to_status = 'failed' then coalesce(new.detail->>'failure_kind', 'delivery_failed')
    when new.to_status = 'disputed' then 'dispute' end;
  if v_kind is not null then
    select route_id into v_route from public.delivery_orders where id = new.order_id;
    perform app_private.open_exception_core(new.organization_id, new.order_id, v_route, v_kind, null, 'system',
      coalesce(new.reason, v_kind) || ' (order event ' || new.id || ')');
  end if;
  return null;
end; $$;
create trigger order_events_open_exceptions after insert on public.order_events for each row execute function app_private.exceptions_from_order_events();

create or replace function public.open_exception(p_kind text, p_order uuid, p_description text, p_severity text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_scopes text[];
begin
  select * into v_o from public.delivery_orders where id = p_order;
  v_scopes := case when found then app_private.order_actor_scopes(v_o) else '{}' end;
  perform app_private.require(cardinality(v_scopes) > 0, 'order not found', 'P0002');
  perform app_private.require(p_severity is null or 'ops' = any(v_scopes), 'only operations can set severity');
  return app_private.open_exception_core(v_o.organization_id, v_o.id, v_o.route_id, p_kind, p_severity,
    case when 'system' = any(v_scopes) then 'system' when 'ops' = any(v_scopes) then 'ops' when 'courier' = any(v_scopes) then 'courier'
         when 'merchant' = any(v_scopes) then 'merchant' else 'customer' end, p_description);
end; $$;

-- Courier reports a failed attempt with a specific cause; order -> failed, exception opened by event trigger.
create or replace function public.report_delivery_failure(p_order uuid, p_kind text, p_description text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders;
begin
  perform app_private.require(p_kind in ('recipient_unavailable','incorrect_address','vehicle_breakdown','missing_package','damaged_package','failed_proof'),
    'unsupported failure kind', '22023');
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and 'courier' = any(app_private.order_actor_scopes(v_o)), 'order not assigned to you', '42501');
  perform app_private.force_order_status(p_order, 'failed', 'courier', p_description, jsonb_build_object('failure_kind', p_kind));
end; $$;

create or replace function public.acknowledge_exception(p_id uuid, p_owner uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']) or (select auth.uid()) is null, 'operations only');
  update public.exceptions set status = 'acknowledged', owner_user_id = coalesce(p_owner, (select auth.uid()))
   where id = p_id and status in ('open','acknowledged');
  perform app_private.require(found, 'exception not open', '22023');
end; $$;

-- Bounded retries: exceeding max_retries escalates severity (sev4->sev1), resets ownership and SLA.
create or replace function public.record_recovery_attempt(p_id uuid, p_action text, p_succeeded boolean, p_note text) returns text
language plpgsql security definer set search_path = '' as $$
declare v public.exceptions; v_sev text;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']) or (select auth.uid()) is null, 'operations only');
  select * into v from public.exceptions where id = p_id for update;
  perform app_private.require(found and v.status in ('open','acknowledged'), 'exception not open', '22023');
  perform app_private.require(v.retry_count < v.max_retries or p_succeeded, 'retry budget exhausted; resolve or escalate manually', '22023');
  v_sev := case when not p_succeeded and v.retry_count + 1 >= v.max_retries
                then case v.severity when 'sev4' then 'sev3' when 'sev3' then 'sev2' else 'sev1' end else v.severity end;
  update public.exceptions set retry_count = retry_count + 1, severity = v_sev,
    owner_user_id = case when v_sev <> v.severity then null else owner_user_id end,
    status = case when v_sev <> v.severity then 'open' else status end,
    due_at = case when v_sev <> v.severity then now() + app_private.sla(v_sev) else due_at end,
    recovery_log = recovery_log || jsonb_build_array(jsonb_build_object('at', now(), 'action', p_action, 'succeeded', p_succeeded,
      'note', p_note, 'actor', app_private.actor_id()))
  where id = p_id;
  if v_sev <> v.severity then
    perform app_private.emit('exception.escalated', v.organization_id, p_id::text, jsonb_build_object('from', v.severity, 'to', v_sev));
  end if;
  return v_sev;
end; $$;

create or replace function public.resolve_exception(p_id uuid, p_root_cause text, p_resolution text, p_evidence jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']) or (select auth.uid()) is null, 'operations only');
  update public.exceptions set status = 'resolved', root_cause = p_root_cause, resolution = p_resolution,
    resolution_evidence = coalesce(p_evidence, '{}'), resolved_at = now() where id = p_id and status in ('open','acknowledged');
  perform app_private.require(found, 'exception not open', '22023');
  perform app_private.audit((select organization_id from public.exceptions where id = p_id), 'exception.resolved', 'exception', p_id::text,
    null, jsonb_build_object('root_cause', p_root_cause));
end; $$;

create or replace function public.set_exception_recommendations(p_id uuid, p_actions jsonb) returns void
language sql security definer set search_path = '' as $$
  update public.exceptions set recommended_actions = p_actions where id = p_id and status in ('open','acknowledged');
$$;
revoke all on function public.set_exception_recommendations(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.set_exception_recommendations(uuid, jsonb) to service_role;

-- Cron: late deliveries (window passed, not delivered).
create or replace function public.detect_late_deliveries() returns int
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_n int := 0;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  for v_o in select * from public.delivery_orders where window_end < now()
             and status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff') loop
    perform app_private.open_exception_core(v_o.organization_id, v_o.id, v_o.route_id, 'late_delivery', null, 'system',
      format('delivery window ended %s; status %s', v_o.window_end, v_o.status));
    v_n := v_n + 1;
  end loop;
  return v_n;
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.open_exception(text,uuid,text,text)', 'public.report_delivery_failure(uuid,text,text)',
    'public.acknowledge_exception(uuid,uuid)', 'public.record_recovery_attempt(uuid,text,boolean,text)',
    'public.resolve_exception(uuid,text,text,jsonb)', 'public.detect_late_deliveries()']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
