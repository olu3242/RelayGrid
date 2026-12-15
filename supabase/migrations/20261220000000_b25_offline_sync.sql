-- B25 offline-first courier sync: server receipts make every queued courier step idempotent by client_event_id,
-- including order transitions (custody events already are). Late replays of steps that were applied are duplicates,
-- never conflicts; steps the order has moved past for another reason are conflicts, never silent overwrites.

create table public.courier_sync_receipts (
  courier_user_id uuid not null references auth.users(id),
  client_event_id text not null check (client_event_id ~ '^[A-Za-z0-9_-]{8,100}$'),
  order_id uuid not null references public.delivery_orders(id),
  kind text not null check (kind in ('transition')),
  from_status text not null, to_status text not null,
  captured_at timestamptz not null,
  received_at timestamptz not null default now(),
  primary key (courier_user_id, client_event_id)
);
alter table public.courier_sync_receipts enable row level security;
revoke all on public.courier_sync_receipts from anon, authenticated;
grant select on public.courier_sync_receipts to authenticated;
create policy courier_sync_receipts_read on public.courier_sync_receipts for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));
create trigger courier_sync_receipts_immutable before update or delete on public.courier_sync_receipts
  for each row execute function app_private.append_only();

-- Returns applied | duplicate | conflict:<current status> | conflict:reassigned. Authorization and transition rules stay in transition_order.
create or replace function public.apply_offline_transition(p_order uuid, p_from text, p_to text, p_client_event_id text,
  p_captured_at timestamptz, p_reason text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_status text; v_order public.delivery_orders; v_scopes text[];
begin
  perform app_private.require(v_uid is not null, 'courier session required');
  perform app_private.require(coalesce(p_client_event_id, '') ~ '^[A-Za-z0-9_-]{8,100}$', 'malformed client_event_id', '22023');
  if exists (select 1 from public.courier_sync_receipts where courier_user_id = v_uid and client_event_id = p_client_event_id) then
    return 'duplicate';
  end if;
  perform app_private.require(p_captured_at <= now() + interval '5 minutes' and p_captured_at >= now() - interval '72 hours',
    'capture time outside the accepted offline window', '22023');
  select * into v_order from public.delivery_orders where id = p_order for update;
  perform app_private.require(found, 'order not found', 'P0002');
  v_scopes := app_private.order_actor_scopes(v_order);
  if not (v_scopes && array['courier','ops']) then
    -- No status oracle: only a courier who once accepted this order learns that it was taken off their route.
    if exists (select 1 from public.courier_sync_receipts where courier_user_id = v_uid and order_id = p_order)
       or exists (select 1 from public.custody_events where courier_user_id = v_uid and order_id = p_order)
       or exists (select 1 from public.route_stops rs join public.audit_events a
                    on a.action = 'route.reassigned' and a.entity_type = 'route' and a.entity_id = rs.route_id::text
                  where rs.order_id = p_order and a.after_data->>'previous_courier' = v_uid::text) then
      return 'conflict:reassigned';
    end if;
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  v_status := v_order.status;
  if v_status <> p_from then return 'conflict:' || v_status; end if;
  perform public.transition_order(p_order, p_to, p_reason);
  insert into public.courier_sync_receipts (courier_user_id, client_event_id, order_id, kind, from_status, to_status, captured_at)
  values (v_uid, p_client_event_id, p_order, 'transition', p_from, p_to, p_captured_at);
  return 'applied';
end; $$;
revoke all on function public.apply_offline_transition(uuid, text, text, text, timestamptz, text) from public, anon;
grant execute on function public.apply_offline_transition(uuid, text, text, text, timestamptz, text) to authenticated;
