-- B05: order management engine. Canonical lifecycle, server-validated transitions, append-only order
-- events, idempotent creation, duplicate-reference protection, amendments, multi-stop, batch, recurring, B2C.

create or replace function app_private.append_only() returns trigger language plpgsql set search_path = '' as $$
begin raise exception '% is append-only', tg_table_name using errcode = '42501'; end; $$;

alter table public.delivery_orders drop constraint if exists delivery_orders_status_check;
alter table public.delivery_orders add constraint delivery_orders_status_check check (status in (
  'draft','quoted','confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up',
  'in_transit','arrived_dropoff','delivered','settlement_pending','settled','closed',
  'cancelled','failed','return_required','returned','disputed','on_hold'));

alter table public.delivery_orders
  add column customer_user_id uuid references auth.users(id) on delete set null,
  add column merchant_reference text check (merchant_reference is null or length(merchant_reference) <= 80),
  add column idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 200),
  add column source text not null default 'portal' check (source in ('portal','csv','api','recurring','customer','ops')),
  add column service_level text not null default 'standard' check (service_level in ('standard','scheduled','express')),
  add column service_category text not null default 'parcel' check (service_category in
    ('parcel','documents','flowers','bakery','retail','auto_parts','office_supplies','print')),
  add column pickup_postal_code text check (pickup_postal_code ~ '^[0-9]{5}$'),
  add column dropoff_postal_code text check (dropoff_postal_code ~ '^[0-9]{5}$'),
  add column pickup_lat numeric(9,6) check (pickup_lat between -90 and 90),
  add column pickup_lng numeric(9,6) check (pickup_lng between -180 and 180),
  add column dropoff_lat numeric(9,6) check (dropoff_lat between -90 and 90),
  add column dropoff_lng numeric(9,6) check (dropoff_lng between -180 and 180),
  add column pickup_contact_name text, add column pickup_contact_phone text,
  add column recipient_name text, add column recipient_phone text,
  add column pickup_instructions text check (length(pickup_instructions) <= 500),
  add column dropoff_instructions text check (length(dropoff_instructions) <= 500),
  add column package_count int not null default 1 check (package_count between 1 and 50),
  add column weight_grams int check (weight_grams between 1 and 45000),
  add column length_cm int check (length_cm between 1 and 200),
  add column width_cm int check (width_cm between 1 and 200),
  add column height_cm int check (height_cm between 1 and 200),
  add column proof_policy jsonb not null default '{"photo": true, "signature": false, "pin": false}',
  add column window_start timestamptz, add column window_end timestamptz,
  add column recurring_schedule_id uuid,
  add column return_of_order_id uuid references public.delivery_orders(id),
  add column quoted_price_cents int check (quoted_price_cents >= 0),
  add column currency text not null default 'USD' check (currency = 'USD'),
  add column current_quote_id uuid,
  add column route_id uuid,
  add column hold_reason text, add column cancel_reason text,
  add column version int not null default 1,
  add constraint delivery_orders_window_check check (window_end is null or window_start is null or window_end > window_start),
  add constraint delivery_orders_proof_policy_check check (jsonb_typeof(proof_policy) = 'object');
create unique index delivery_orders_idempotency_idx on public.delivery_orders(organization_id, idempotency_key)
  where idempotency_key is not null;
create index delivery_orders_status_idx on public.delivery_orders(status, window_start);
create index delivery_orders_customer_idx on public.delivery_orders(customer_user_id) where customer_user_id is not null;
create index delivery_orders_reference_idx on public.delivery_orders(organization_id, merchant_reference, created_at desc)
  where merchant_reference is not null;

create policy orders_customer_read on public.delivery_orders for select to authenticated
  using (delivery_orders.customer_user_id = (select auth.uid()) and app_private.current_user_active());
-- D-014: platform operations sees merchant orders once submitted for fulfilment (not drafts/quotes);
-- other tenant data still requires an HQ grant. Couriers never read orders via org membership.
create policy orders_ops_read on public.delivery_orders for select to authenticated
  using (delivery_orders.status not in ('draft','quoted') and app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
drop policy orders_member_read on public.delivery_orders;
create policy orders_member_read on public.delivery_orders for select to authenticated
  using (app_private.has_org_role(delivery_orders.organization_id, array['owner','admin','dispatcher','finance','viewer']));

-- Additional drop-off stops for multi-stop orders.
create table public.order_stops (
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  seq int not null check (seq between 1 and 9),
  address text not null, postal_code text check (postal_code ~ '^[0-9]{5}$'),
  lat numeric(9,6), lng numeric(9,6), recipient_name text, instructions text,
  completed_at timestamptz,
  primary key (order_id, seq)
);
alter table public.order_stops enable row level security;
revoke all on public.order_stops from anon, authenticated;
grant select on public.order_stops to authenticated;
create policy order_stops_read on public.order_stops for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = order_stops.order_id));

-- Lifecycle state machine.
create table app_private.order_transitions (
  from_status text not null, to_status text not null, scopes text[] not null, reason_required boolean not null default false,
  primary key (from_status, to_status)
);
insert into app_private.order_transitions values
 ('draft','quoted','{system}',false), ('draft','cancelled','{merchant,customer,ops}',true),
 ('quoted','confirmed','{merchant,customer,ops}',false), ('quoted','cancelled','{merchant,customer,ops}',true),
 ('confirmed','ready_for_pickup','{merchant,ops,system}',false), ('confirmed','cancelled','{merchant,customer,ops}',true),
 ('confirmed','on_hold','{ops,system}',true),
 ('ready_for_pickup','planned','{ops,system}',false), ('ready_for_pickup','cancelled','{merchant,ops}',true),
 ('ready_for_pickup','on_hold','{ops,system,merchant}',true),
 ('planned','offered','{ops,system}',false), ('planned','ready_for_pickup','{ops,system}',true),
 ('planned','on_hold','{ops,system}',true), ('planned','cancelled','{ops}',true),
 ('offered','assigned','{system}',false), ('offered','planned','{ops,system}',true),
 ('assigned','arrived_pickup','{courier}',false), ('assigned','planned','{ops,system}',true),
 ('assigned','on_hold','{ops}',true), ('assigned','cancelled','{ops}',true),
 ('arrived_pickup','picked_up','{courier}',false), ('arrived_pickup','on_hold','{courier,ops}',true),
 ('arrived_pickup','cancelled','{ops}',true),
 ('picked_up','in_transit','{courier}',false), ('picked_up','failed','{courier,ops}',true),
 ('in_transit','arrived_dropoff','{courier}',false), ('in_transit','failed','{courier,ops}',true),
 ('arrived_dropoff','delivered','{courier}',false), ('arrived_dropoff','failed','{courier,ops}',true),
 ('delivered','settlement_pending','{system,ops}',false), ('delivered','disputed','{merchant,customer,ops}',true),
 ('settlement_pending','settled','{system}',false), ('settlement_pending','disputed','{merchant,customer,ops}',true),
 ('settled','closed','{system,ops}',false), ('settled','disputed','{merchant,customer,ops}',true),
 ('disputed','settlement_pending','{ops}',true), ('disputed','closed','{ops}',true),
 ('failed','return_required','{ops,system}',true), ('failed','planned','{ops}',true),
 ('return_required','returned','{courier,ops}',false), ('returned','closed','{ops,system}',false),
 ('on_hold','ready_for_pickup','{ops,merchant}',false), ('on_hold','arrived_pickup','{courier,ops}',false),
 ('on_hold','planned','{ops}',false), ('on_hold','cancelled','{ops,merchant}',true);

create table public.order_events (
  id bigint generated always as identity primary key,
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  organization_id uuid not null,
  from_status text, to_status text not null,
  event text not null default 'status_changed',
  actor_user_id uuid, source text not null check (source in ('user','system','agent','courier','customer','ops')),
  reason text, correlation_id uuid, detail jsonb,
  created_at timestamptz not null default now()
);
create index order_events_order_idx on public.order_events(order_id, id);
alter table public.order_events enable row level security;
revoke all on public.order_events from anon, authenticated;
revoke all on sequence public.order_events_id_seq from anon, authenticated;
grant select on public.order_events to authenticated;
create policy order_events_read on public.order_events for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = order_events.order_id));
create trigger order_events_append_only before update or delete on public.order_events
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();

-- Scopes the current actor holds on an order (extended by later batches, e.g. courier in B09).
create or replace function app_private.order_actor_scopes(p_order public.delivery_orders) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare v text[] := '{}';
begin
  if (select auth.uid()) is null then return array['system','ops']; end if;
  if not app_private.current_user_active() then return v; end if;
  if app_private.has_org_role(p_order.organization_id, array['owner','admin','dispatcher']) then v := array_append(v, 'merchant'); end if;
  if p_order.customer_user_id = (select auth.uid()) then v := array_append(v, 'customer'); end if;
  if app_private.is_platform_role(array['owner','admin','dispatcher']) then v := array_append(v, 'ops'); end if;
  return v;
end; $$;

-- Extension point for batch-specific guards (evidence, settlement, cancellation eligibility).
create or replace function app_private.order_transition_guard(p_order public.delivery_orders, p_to text) returns void
language plpgsql stable security definer set search_path = '' as $$ begin return; end; $$;

create or replace function app_private.record_order_event(p_order public.delivery_orders, p_from text, p_to text, p_event text,
  p_source text, p_reason text, p_correlation uuid, p_detail jsonb default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.order_events (order_id, organization_id, from_status, to_status, event, actor_user_id, source, reason, correlation_id, detail)
  values (p_order.id, p_order.organization_id, p_from, p_to, p_event, app_private.actor_id(), p_source, p_reason, p_correlation, p_detail);
  perform app_private.emit('order.' || p_event, p_order.organization_id, p_order.id::text,
    jsonb_build_object('from', p_from, 'to', p_to, 'reason', p_reason) || coalesce(p_detail, '{}'), p_correlation);
end; $$;

create or replace function public.transition_order(p_order_id uuid, p_to text, p_reason text default null,
  p_expected_version int default null, p_correlation_id uuid default null)
returns int language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_t app_private.order_transitions; v_scopes text[]; v_source text;
begin
  select * into v_o from public.delivery_orders where id = p_order_id for update;
  perform app_private.require(found, 'order not found', 'P0002');
  v_scopes := app_private.order_actor_scopes(v_o);
  perform app_private.require(cardinality(v_scopes) > 0, 'order not found', 'P0002');
  perform app_private.require(p_expected_version is null or p_expected_version = v_o.version,
    format('version conflict: expected %s, current %s', p_expected_version, v_o.version), '40001');
  select * into v_t from app_private.order_transitions where from_status = v_o.status and to_status = p_to;
  perform app_private.require(found, format('invalid transition %s -> %s', v_o.status, p_to), '22023');
  perform app_private.require(v_t.scopes && v_scopes, format('not permitted to move order %s -> %s', v_o.status, p_to));
  perform app_private.require(not v_t.reason_required or length(trim(coalesce(p_reason, ''))) >= 3, 'reason required', '22023');
  perform app_private.order_transition_guard(v_o, p_to);
  v_source := case when 'system' = any(v_scopes) then 'system' when 'courier' = any(v_scopes) and 'courier' = any(v_t.scopes) then 'courier'
                   when 'ops' = any(v_scopes) and 'ops' = any(v_t.scopes) then 'ops'
                   when 'customer' = any(v_scopes) and not ('merchant' = any(v_scopes)) then 'customer' else 'user' end;
  update public.delivery_orders set status = p_to, version = version + 1, updated_at = now(),
    cancel_reason = case when p_to = 'cancelled' then trim(p_reason) else cancel_reason end,
    hold_reason = case when p_to = 'on_hold' then trim(p_reason) when status = 'on_hold' then null else hold_reason end
  where id = p_order_id;
  perform app_private.record_order_event(v_o, v_o.status, p_to, 'status_changed', v_source, trim(p_reason), p_correlation_id);
  return v_o.version + 1;
end; $$;

-- Creation: idempotent per (org, key); pilot service-area enforcement; duplicate merchant reference guard.
create or replace function app_private.serving_territory(p_postal text) returns uuid
language sql stable security definer set search_path = '' as $$
  select t.id from public.territory_service_areas a join public.territories t on t.id = a.territory_id
  where a.postal_code = p_postal and t.status in ('pilot','active') order by t.created_at limit 1
$$;

create or replace function app_private.create_order_core(p_org uuid, p jsonb, p_key text, p_source text, p_customer uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_actor uuid := app_private.actor_id(); v_terr uuid; v_pick_terr uuid; v_stop jsonb; v_i int := 0; v_o public.delivery_orders;
begin
  perform app_private.require(v_actor is not null, 'actor required');
  if p_key is not null then
    select id into v_id from public.delivery_orders where organization_id = p_org and idempotency_key = p_key;
    if found then return v_id; end if;
  end if;
  perform app_private.require(coalesce(p->>'pickup_address','') <> '' and coalesce(p->>'dropoff_address','') <> '',
    'pickup_address and dropoff_address required', '22023');
  v_pick_terr := app_private.serving_territory(p->>'pickup_postal_code');
  v_terr := app_private.serving_territory(p->>'dropoff_postal_code');
  perform app_private.require(v_pick_terr is not null and v_terr is not null, 'pickup or drop-off outside the service area', '22023');
  if p->>'merchant_reference' is not null and coalesce((p->>'allow_duplicate_reference')::boolean, false) is false then
    perform app_private.require(not exists (select 1 from public.delivery_orders
      where organization_id = p_org and merchant_reference = p->>'merchant_reference'
        and created_at > now() - interval '24 hours' and status not in ('cancelled')),
      format('possible duplicate: merchant reference %s already used in the last 24h', p->>'merchant_reference'), '23505');
  end if;
  insert into public.delivery_orders (organization_id, requested_by, customer_user_id, territory_id, pickup_address, dropoff_address,
    pickup_postal_code, dropoff_postal_code, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, pickup_contact_name, pickup_contact_phone,
    recipient_name, recipient_phone, pickup_instructions, dropoff_instructions, package_count, weight_grams, length_cm, width_cm, height_cm,
    proof_policy, window_start, window_end, service_level, service_category, merchant_reference, idempotency_key, source,
    recurring_schedule_id, return_of_order_id)
  values (p_org, v_actor, p_customer, v_terr, p->>'pickup_address', p->>'dropoff_address',
    p->>'pickup_postal_code', p->>'dropoff_postal_code', (p->>'pickup_lat')::numeric, (p->>'pickup_lng')::numeric,
    (p->>'dropoff_lat')::numeric, (p->>'dropoff_lng')::numeric, p->>'pickup_contact_name', p->>'pickup_contact_phone',
    p->>'recipient_name', p->>'recipient_phone', p->>'pickup_instructions', p->>'dropoff_instructions',
    coalesce((p->>'package_count')::int, 1), (p->>'weight_grams')::int, (p->>'length_cm')::int, (p->>'width_cm')::int, (p->>'height_cm')::int,
    coalesce(p->'proof_policy', '{"photo": true, "signature": false, "pin": false}'),
    (p->>'window_start')::timestamptz, (p->>'window_end')::timestamptz,
    coalesce(p->>'service_level', 'standard'), coalesce(p->>'service_category', 'parcel'), p->>'merchant_reference', p_key, p_source,
    (p->>'recurring_schedule_id')::uuid, (p->>'return_of_order_id')::uuid)
  returning * into v_o;
  for v_stop in select * from jsonb_array_elements(coalesce(p->'additional_stops', '[]')) loop
    v_i := v_i + 1;
    perform app_private.require(app_private.serving_territory(v_stop->>'postal_code') is not null, 'additional stop outside the service area', '22023');
    insert into public.order_stops (order_id, seq, address, postal_code, lat, lng, recipient_name, instructions)
    values (v_o.id, v_i, v_stop->>'address', v_stop->>'postal_code', (v_stop->>'lat')::numeric, (v_stop->>'lng')::numeric,
            v_stop->>'recipient_name', v_stop->>'instructions');
  end loop;
  perform app_private.record_order_event(v_o, null, 'draft', 'created', case when p_customer is not null then 'customer' else 'user' end,
                                         null, null, jsonb_build_object('source', p_source, 'additional_stops', v_i));
  return v_o.id;
end; $$;
revoke all on function app_private.create_order_core(uuid, jsonb, text, text, uuid) from public;

create or replace function public.create_order(p_org uuid, p jsonb, p_idempotency_key text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher'])
    or app_private.is_platform_role(array['owner','admin','dispatcher']) or (select auth.uid()) is null,
    'not permitted to create orders for this organization');
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind in ('merchant','enterprise','platform')
                              and status = 'active'), 'organization cannot place orders', '22023');
  return app_private.create_order_core(p_org, p, p_idempotency_key,
    case when (select auth.uid()) is null then coalesce(p->>'source', 'api')
         when app_private.has_org_role(p_org, array['owner','admin','dispatcher']) then coalesce(nullif(p->>'source', 'ops'), 'portal') else 'ops' end, null);
end; $$;

-- B2C: any active user books a delivery owned by the platform org with themselves as customer.
create or replace function public.create_customer_order(p jsonb, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_platform uuid := app_private.platform_org_id();
begin
  perform app_private.require((select auth.uid()) is not null and app_private.current_user_active(), 'active account required');
  perform app_private.require(v_platform is not null, 'platform organization not configured', '55000');
  perform app_private.require(p_idempotency_key is not null, 'idempotency key required', '22023');
  return app_private.create_order_core(v_platform, p - 'merchant_reference', (select auth.uid())::text || ':' || p_idempotency_key,
                                       'customer', (select auth.uid()));
end; $$;

create or replace function public.create_orders_batch(p_org uuid, p_orders jsonb, p_batch_key text)
returns uuid[] language plpgsql security definer set search_path = '' as $$
declare v_ids uuid[] := '{}'; v_row jsonb; v_n int := 0;
begin
  perform app_private.require(jsonb_typeof(p_orders) = 'array' and jsonb_array_length(p_orders) between 1 and 500, '1..500 orders per batch', '22023');
  perform app_private.require(length(coalesce(p_batch_key, '')) >= 8, 'batch key required', '22023');
  for v_row in select * from jsonb_array_elements(p_orders) loop
    v_n := v_n + 1;
    begin
      v_ids := v_ids || public.create_order(p_org, v_row || '{"source":"csv"}', coalesce(v_row->>'idempotency_key', p_batch_key || ':' || v_n));
    exception when others then
      raise exception 'row %: %', v_n, sqlerrm using errcode = sqlstate;
    end;
  end loop;
  return v_ids;
end; $$;

create or replace function public.amend_order(p_order_id uuid, p_expected_version int, p_patch jsonb, p_reason text)
returns int language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_scopes text[]; v_bad text; v_requote boolean; v_new jsonb;
  c_allowed text[] := array['pickup_address','dropoff_address','pickup_postal_code','dropoff_postal_code','pickup_lat','pickup_lng',
    'dropoff_lat','dropoff_lng','pickup_contact_name','pickup_contact_phone','recipient_name','recipient_phone','pickup_instructions',
    'dropoff_instructions','package_count','weight_grams','length_cm','width_cm','height_cm','window_start','window_end','service_level'];
  c_price text[] := array['pickup_address','dropoff_address','pickup_postal_code','dropoff_postal_code','pickup_lat','pickup_lng',
    'dropoff_lat','dropoff_lng','package_count','weight_grams','length_cm','width_cm','height_cm','window_start','window_end','service_level'];
begin
  select * into v_o from public.delivery_orders where id = p_order_id for update;
  perform app_private.require(found, 'order not found', 'P0002');
  v_scopes := app_private.order_actor_scopes(v_o);
  perform app_private.require(v_scopes && array['merchant','customer','ops','system'], 'order not found', 'P0002');
  perform app_private.require(p_expected_version = v_o.version, format('version conflict: expected %s, current %s', p_expected_version, v_o.version), '40001');
  perform app_private.require(v_o.status in ('draft','quoted','confirmed','ready_for_pickup'), format('order cannot be amended in status %s', v_o.status), '22023');
  select k into v_bad from jsonb_object_keys(p_patch) k where k <> all(c_allowed) limit 1;
  perform app_private.require(v_bad is null, format('field %s cannot be amended', v_bad), '22023');
  if p_patch ? 'dropoff_postal_code' then
    perform app_private.require(app_private.serving_territory(p_patch->>'dropoff_postal_code') is not null, 'drop-off outside the service area', '22023');
  end if;
  v_requote := exists (select 1 from jsonb_object_keys(p_patch) k where k = any(c_price));
  v_new := to_jsonb(v_o) || p_patch;
  update public.delivery_orders d set
    pickup_address = x.pickup_address, dropoff_address = x.dropoff_address, pickup_postal_code = x.pickup_postal_code,
    dropoff_postal_code = x.dropoff_postal_code, pickup_lat = x.pickup_lat, pickup_lng = x.pickup_lng, dropoff_lat = x.dropoff_lat,
    dropoff_lng = x.dropoff_lng, pickup_contact_name = x.pickup_contact_name, pickup_contact_phone = x.pickup_contact_phone,
    recipient_name = x.recipient_name, recipient_phone = x.recipient_phone, pickup_instructions = x.pickup_instructions,
    dropoff_instructions = x.dropoff_instructions, package_count = x.package_count, weight_grams = x.weight_grams,
    length_cm = x.length_cm, width_cm = x.width_cm, height_cm = x.height_cm, window_start = x.window_start, window_end = x.window_end,
    service_level = x.service_level, territory_id = coalesce(app_private.serving_territory(x.dropoff_postal_code), d.territory_id),
    status = case when v_requote then 'draft' else d.status end,
    quoted_price_cents = case when v_requote then null else d.quoted_price_cents end,
    current_quote_id = case when v_requote then null else d.current_quote_id end,
    version = d.version + 1
  from jsonb_populate_record(null::public.delivery_orders, v_new) x where d.id = p_order_id;
  perform app_private.record_order_event(v_o, v_o.status, case when v_requote then 'draft' else v_o.status end, 'amended',
    case when 'ops' = any(v_scopes) then 'ops' else 'user' end, trim(p_reason), null,
    jsonb_build_object('fields', (select jsonb_agg(k) from jsonb_object_keys(p_patch) k), 'requote_required', v_requote));
  return v_o.version + 1;
end; $$;

-- Recurring schedules (America/Chicago local windows).
create table public.recurring_schedules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) between 2 and 80),
  template jsonb not null,
  days_of_week int[] not null check (days_of_week <@ array[0,1,2,3,4,5,6] and cardinality(days_of_week) > 0),
  window_start_local time not null, window_end_local time not null check (window_end_local > window_start_local),
  timezone text not null default 'America/Chicago',
  starts_on date not null default current_date, ends_on date,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.recurring_schedules enable row level security;
revoke all on public.recurring_schedules from anon, authenticated;
grant select on public.recurring_schedules to authenticated;
create policy recurring_schedules_read on public.recurring_schedules for select to authenticated
  using (app_private.is_org_member(recurring_schedules.organization_id) or app_private.is_platform_role(array['owner','admin','dispatcher']));

create or replace function public.upsert_recurring_schedule(p_id uuid, p_org uuid, p_name text, p_template jsonb, p_days int[],
  p_start time, p_end time, p_starts_on date, p_ends_on date, p_active boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher'])
    or app_private.is_platform_role(array['owner','admin','dispatcher']), 'not permitted');
  perform app_private.require(app_private.serving_territory(p_template->>'dropoff_postal_code') is not null
    and app_private.serving_territory(p_template->>'pickup_postal_code') is not null, 'template outside the service area', '22023');
  insert into public.recurring_schedules (id, organization_id, name, template, days_of_week, window_start_local, window_end_local,
    starts_on, ends_on, active, created_by)
  values (coalesce(p_id, gen_random_uuid()), p_org, p_name, p_template - 'idempotency_key', p_days, p_start, p_end,
          coalesce(p_starts_on, current_date), p_ends_on, coalesce(p_active, true), (select auth.uid()))
  on conflict (id) do update set name = excluded.name, template = excluded.template, days_of_week = excluded.days_of_week,
    window_start_local = excluded.window_start_local, window_end_local = excluded.window_end_local,
    starts_on = excluded.starts_on, ends_on = excluded.ends_on, active = excluded.active
    where public.recurring_schedules.organization_id = p_org
  returning id into v_id;
  perform app_private.require(v_id is not null, 'schedule not found', 'P0002');
  perform app_private.audit(p_org, 'recurring_schedule.upserted', 'recurring_schedule', v_id::text);
  return v_id;
end; $$;

-- Idempotent per (schedule, date): safe for cron retries.
create or replace function public.generate_recurring_orders(p_date date)
returns int language plpgsql security definer set search_path = '' as $$
declare s public.recurring_schedules; v_n int := 0;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'not permitted');
  for s in select * from public.recurring_schedules where active and p_date >= starts_on and (ends_on is null or p_date <= ends_on)
             and extract(dow from p_date)::int = any(days_of_week) loop
    if (select auth.uid()) is null then   -- cron path: attribute to the schedule owner
      perform set_config('app.actor_user_id', coalesce(s.created_by::text, ''), true);
    end if;
    perform app_private.create_order_core(s.organization_id,
      s.template || jsonb_build_object('window_start', (p_date + s.window_start_local) at time zone s.timezone,
                                       'window_end', (p_date + s.window_end_local) at time zone s.timezone,
                                       'service_level', 'scheduled', 'recurring_schedule_id', s.id, 'allow_duplicate_reference', true),
      'recurring:' || s.id || ':' || p_date, 'recurring', null);
    v_n := v_n + 1;
  end loop;
  return v_n;
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.transition_order(uuid,text,text,int,uuid)', 'public.create_order(uuid,jsonb,text)',
    'public.create_customer_order(jsonb,text)', 'public.create_orders_batch(uuid,jsonb,text)', 'public.amend_order(uuid,int,jsonb,text)',
    'public.upsert_recurring_schedule(uuid,uuid,text,jsonb,int[],time,time,date,date,boolean)', 'public.generate_recurring_orders(date)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
