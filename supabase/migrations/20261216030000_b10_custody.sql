-- B10: chain of custody. Idempotent offline-safe evidence capture (unique client_event_id per courier),
-- SHA-256 integrity hashes, private storage paths, PIN verification with lockout, and an evidence gate on
-- picked_up / delivered transitions driven by each order's proof_policy.

create table public.custody_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  route_id uuid references public.routes(id),
  courier_user_id uuid not null references auth.users(id),
  kind text not null check (kind in ('pickup_scan','pickup_photo','delivery_photo','signature','pin_verified','recipient_confirmed',
                                     'failed_attempt_photo','location_ping','package_condition')),
  client_event_id text not null check (length(client_event_id) between 8 and 100),
  evidence_sha256 text check (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  storage_path text check (storage_path ~ '^evidence/[0-9a-f-]{36}/[0-9a-f-]{36}/[A-Za-z0-9._-]+$'),
  payload jsonb not null default '{}',
  lat numeric(9,6), lng numeric(9,6), accuracy_m int,
  captured_at timestamptz not null,
  received_at timestamptz not null default now(),
  unique (courier_user_id, client_event_id),
  check (kind not in ('pickup_photo','delivery_photo','signature','failed_attempt_photo') or (evidence_sha256 is not null and storage_path is not null))
);
create index custody_events_order_idx on public.custody_events(order_id, kind);
alter table public.custody_events enable row level security;
revoke all on public.custody_events from anon, authenticated;
grant select on public.custody_events to authenticated;
create policy custody_events_read on public.custody_events for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = custody_events.order_id));
create trigger custody_events_append_only before update or delete on public.custody_events
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();

create or replace function public.record_custody_event(p_order uuid, p_kind text, p_client_event_id text, p_sha256 text,
  p_storage_path text, p_payload jsonb, p_lat numeric, p_lng numeric, p_captured_at timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_id uuid; v_uid uuid := (select auth.uid());
begin
  select id into v_id from public.custody_events where courier_user_id = v_uid and client_event_id = p_client_event_id;
  if found then return v_id; end if;                                         -- offline replay: idempotent
  select * into v_o from public.delivery_orders where id = p_order;
  perform app_private.require(found and 'courier' = any(app_private.order_actor_scopes(v_o)), 'order not assigned to you', '42501');
  perform app_private.require(p_kind <> 'pin_verified', 'PIN verification is recorded by verify_delivery_pin', '22023');
  perform app_private.require(p_captured_at <= now() + interval '5 minutes' and p_captured_at >= now() - interval '72 hours',
    'capture time outside the accepted offline window', '22023');
  perform app_private.require(p_storage_path is null or p_storage_path like 'evidence/' || v_o.organization_id || '/' || v_o.id || '/%',
    'evidence path must be scoped to the order', '22023');
  insert into public.custody_events (order_id, route_id, courier_user_id, kind, client_event_id, evidence_sha256, storage_path, payload,
    lat, lng, captured_at)
  values (p_order, v_o.route_id, v_uid, p_kind, p_client_event_id, p_sha256, p_storage_path, coalesce(p_payload, '{}'), p_lat, p_lng, p_captured_at)
  returning id into v_id;
  return v_id;
end; $$;

create table app_private.delivery_pins (
  order_id uuid primary key references public.delivery_orders(id) on delete cascade,
  pin_hash text not null, attempts int not null default 0, locked boolean not null default false, issued_at timestamptz not null default now()
);

-- Issued to the recipient (merchant/customer/system); returned once.
create or replace function public.issue_delivery_pin(p_order uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pin text := lpad((floor(random() * 10000))::int::text, 4, '0');
begin
  select * into v_o from public.delivery_orders where id = p_order;
  perform app_private.require(found and app_private.order_actor_scopes(v_o) && array['merchant','customer','system','ops'], 'order not found', 'P0002');
  perform app_private.require(coalesce((v_o.proof_policy->>'pin')::boolean, false), 'order does not require a PIN', '22023');
  insert into app_private.delivery_pins (order_id, pin_hash) values (p_order, encode(sha256(convert_to(p_order || ':' || v_pin, 'UTF8')), 'hex'))
  on conflict (order_id) do update set pin_hash = excluded.pin_hash, attempts = 0, locked = false, issued_at = now();
  return v_pin;
end; $$;

create or replace function public.verify_delivery_pin(p_order uuid, p_pin text, p_client_event_id text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_p app_private.delivery_pins; v_ok boolean;
begin
  select * into v_o from public.delivery_orders where id = p_order;
  perform app_private.require(found and 'courier' = any(app_private.order_actor_scopes(v_o)), 'order not assigned to you', '42501');
  select * into v_p from app_private.delivery_pins where order_id = p_order for update;
  perform app_private.require(found, 'no PIN issued for this order', '22023');
  perform app_private.require(not v_p.locked, 'PIN locked after too many attempts; open an exception', '22023');
  v_ok := v_p.pin_hash = encode(sha256(convert_to(p_order || ':' || p_pin, 'UTF8')), 'hex');
  update app_private.delivery_pins set attempts = attempts + case when v_ok then 0 else 1 end,
    locked = not v_ok and attempts + 1 >= 5 where order_id = p_order;
  if v_ok then
    insert into public.custody_events (order_id, route_id, courier_user_id, kind, client_event_id, captured_at)
    values (p_order, v_o.route_id, (select auth.uid()), 'pin_verified', p_client_event_id, now())
    on conflict (courier_user_id, client_event_id) do nothing;
  end if;
  return v_ok;
end; $$;

create or replace function app_private.evidence_gaps(p_order public.delivery_orders, p_stage text) returns text[]
language sql stable security definer set search_path = '' as $$
  select array_remove(case p_stage
    when 'pickup' then array[
      case when not exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind in ('pickup_scan','pickup_photo'))
           then 'pickup scan or photo' end]
    else array[
      case when coalesce((p_order.proof_policy->>'photo')::boolean, true)
            and not exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'delivery_photo') then 'delivery photo' end,
      case when coalesce((p_order.proof_policy->>'signature')::boolean, false)
            and not exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'signature') then 'signature' end,
      case when coalesce((p_order.proof_policy->>'pin')::boolean, false)
            and not exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'pin_verified') then 'recipient PIN' end]
    end, null)
$$;
revoke all on function app_private.evidence_gaps(public.delivery_orders, text) from public;

create or replace function app_private.order_transition_guard(p_order public.delivery_orders, p_to text) returns void
language plpgsql stable security definer set search_path = '' as $$
declare q public.order_quotes; v_gaps text[];
begin
  if p_to = 'confirmed' then
    select * into q from public.order_quotes where id = p_order.current_quote_id;
    perform app_private.require(found and q.valid_until > now(), 'quote expired; re-quote required', '22023');
    perform app_private.require(q.economically_viable, 'quote fails economic constraints; batch, reschedule or reprice first', '22023');
  elsif p_to = 'picked_up' then
    v_gaps := app_private.evidence_gaps(p_order, 'pickup');
    perform app_private.require(cardinality(v_gaps) = 0, 'missing pickup evidence: ' || array_to_string(v_gaps, ', '), '22023');
  elsif p_to = 'delivered' then
    v_gaps := app_private.evidence_gaps(p_order, 'delivery');
    perform app_private.require(cardinality(v_gaps) = 0, 'delivery evidence policy not satisfied: missing ' || array_to_string(v_gaps, ', '), '22023');
  end if;
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.record_custody_event(uuid,text,text,text,text,jsonb,numeric,numeric,timestamptz)',
    'public.issue_delivery_pin(uuid)', 'public.verify_delivery_pin(uuid,text,text)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
