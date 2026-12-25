-- B86-B95: what a merchant, courier and recipient need after the first delivery. Additive: nullable columns, one table, new
-- functions, and two replaced functions (get_tracking gains two keys; issue_delivery_pin gets a secure random source).

------------------------------------------------------------------------------------------------------------------------
-- B87 recurring orders are priced by the worker. Rows that exist before this migration stay unmanaged (null).
------------------------------------------------------------------------------------------------------------------------
alter table public.recurring_generation_log
  add column pricing text check (pricing in ('pending','priced','attention')),
  add column pricing_attempts int not null default 0,
  add column pricing_next_at timestamptz;
alter table public.recurring_generation_log alter column pricing set default 'pending';
create index recurring_generation_log_pricing_idx on public.recurring_generation_log(pricing_next_at) where pricing = 'pending' and outcome = 'created';

-- Claiming moves pricing_next_at forward, so two workers never price the same order and a crashed attempt is retried later.
create function public.claim_recurring_pricing(p_limit int default 5) returns table (order_id uuid, actor uuid)
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'the recurring timer runs as the service only', '42501');
  -- a person already priced, confirmed or cancelled it
  update public.recurring_generation_log g set pricing = 'priced' from public.delivery_orders d
   where g.pricing = 'pending' and g.outcome = 'created' and d.id = g.order_id and d.status <> 'draft';
  return query
  with due as (
    select g.schedule_id, g.on_date from public.recurring_generation_log g
     where g.pricing = 'pending' and g.outcome = 'created' and g.order_id is not null and coalesce(g.pricing_next_at, '-infinity') <= now()
     order by g.on_date, g.schedule_id limit greatest(1, least(coalesce(p_limit, 5), 50)) for update skip locked)
  update public.recurring_generation_log g
     set pricing_attempts = g.pricing_attempts + 1, pricing_next_at = now() + make_interval(mins => 5 * (3 ^ least(g.pricing_attempts, 4))::int)
    from due, public.delivery_orders d
   where g.schedule_id = due.schedule_id and g.on_date = due.on_date and d.id = g.order_id
  returning g.order_id, d.requested_by;
end; $$;

-- Outcome of one attempt. The merchant is told once: priced (confirm it), or not priced after three attempts (correct it).
create function public.record_recurring_pricing(p_order uuid, p_error text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare g public.recurring_generation_log; d public.delivery_orders; v_name text; v_state text;
begin
  perform app_private.require((select auth.uid()) is null, 'the recurring timer runs as the service only', '42501');
  select * into g from public.recurring_generation_log where recurring_generation_log.order_id = p_order and pricing = 'pending' for update;
  if not found then return 'done'; end if;
  select * into d from public.delivery_orders where id = p_order;
  v_state := case when d.status <> 'draft' then 'priced' when g.pricing_attempts >= 3 then 'attention' else 'pending' end;
  if v_state = 'pending' then return v_state; end if;
  update public.recurring_generation_log set pricing = v_state where schedule_id = g.schedule_id and on_date = g.on_date;
  select name into v_name from public.recurring_schedules where id = g.schedule_id;
  perform public.capture_notification(jsonb_build_object('organization_id', g.organization_id, 'recipient_user_id', d.requested_by,
    'category', 'transactional', 'channel', 'in_app', 'template', 'recurring.' || v_state, 'order_id', p_order, 'source_topic', 'recurring.pricing',
    'dedupe_key', 'recurring-pricing:' || p_order,
    'subject', left(case when v_state = 'priced' then format('%s for %s is priced at $%s: confirm to book', v_name, g.on_date, to_char(coalesce(d.quoted_price_cents, 0) / 100.0, 'FM999990.00'))
                    else format('%s for %s could not be priced: correct it', v_name, g.on_date) end, 200),
    'body', case when v_state = 'priced' then 'Your recurring delivery is waiting for you to confirm it.'
                 else 'Not priced after three attempts: ' || left(coalesce(p_error, 'unknown reason'), 500) end));
  return v_state;
end; $$;
revoke all on function public.claim_recurring_pricing(int), public.record_recurring_pricing(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_recurring_pricing(int), public.record_recurring_pricing(uuid, text) to service_role;

------------------------------------------------------------------------------------------------------------------------
-- B89 a quote lasts 30 minutes, and an order whose quote had expired could only be cancelled. It goes back to draft so it can
-- be priced again. A quote that is still valid is never reopened. Returns whether it was.
------------------------------------------------------------------------------------------------------------------------
create function public.reopen_expired_quote(p_order uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v public.delivery_orders; v_scopes text[];
begin
  select * into v from public.delivery_orders where id = p_order for update;
  perform app_private.require(found, 'order not found', 'P0002');
  v_scopes := app_private.order_actor_scopes(v);
  perform app_private.require(v_scopes && array['merchant','customer','ops','system'], 'order not found', 'P0002');
  if v.status <> 'quoted' or exists (select 1 from public.order_quotes q where q.id = v.current_quote_id and q.valid_until > now()) then return false; end if;
  update public.delivery_orders set status = 'draft', quoted_price_cents = null, current_quote_id = null, version = version + 1 where id = p_order;
  perform app_private.record_order_event(v, 'quoted', 'draft', 'quote_expired', case when 'system' = any(v_scopes) then 'system' else 'user' end, null, null);
  return true;
end; $$;
revoke all on function public.reopen_expired_quote(uuid) from public, anon;
grant execute on function public.reopen_expired_quote(uuid) to authenticated, service_role;

------------------------------------------------------------------------------------------------------------------------
-- B90 merchant address book
------------------------------------------------------------------------------------------------------------------------
create table public.organization_locations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  label text not null check (length(trim(label)) between 1 and 60),
  address text not null check (length(trim(address)) between 5 and 300),
  postal_code text not null check (postal_code ~ '^[0-9]{5}$'),
  lat numeric(9,6) check (lat between -90 and 90), lng numeric(9,6) check (lng between -180 and 180),
  contact_name text check (length(contact_name) <= 120), contact_phone text check (length(contact_phone) <= 40),
  instructions text check (length(instructions) <= 500),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check ((lat is null) = (lng is null))
);
create unique index organization_locations_label_idx on public.organization_locations(organization_id, lower(trim(label)));
create index organization_locations_created_by_idx on public.organization_locations(created_by);
alter table public.organization_locations enable row level security;
revoke all on public.organization_locations from anon, authenticated;
grant select on public.organization_locations to authenticated;
create policy organization_locations_read on public.organization_locations for select to authenticated
  using (app_private.has_org_role(organization_id, array['owner','admin','dispatcher']));

-- Saving under an existing label replaces it.
create function public.save_organization_location(p_org uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher']), 'not permitted', '42501');
  perform app_private.require((select count(*) from public.organization_locations where organization_id = p_org) < 500, 'address book full', '22023');
  insert into public.organization_locations (organization_id, label, address, postal_code, lat, lng, contact_name, contact_phone, instructions, created_by)
  values (p_org, trim(p->>'label'), trim(p->>'address'), p->>'postal_code', (p->>'lat')::numeric, (p->>'lng')::numeric,
          nullif(trim(p->>'contact_name'), ''), nullif(trim(p->>'contact_phone'), ''), nullif(trim(p->>'instructions'), ''), (select auth.uid()))
  on conflict (organization_id, lower(trim(label))) do update set address = excluded.address, postal_code = excluded.postal_code, lat = excluded.lat,
    lng = excluded.lng, contact_name = excluded.contact_name, contact_phone = excluded.contact_phone, instructions = excluded.instructions
  returning id into v_id;
  return v_id;
end; $$;
create function public.delete_organization_location(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select organization_id into v_org from public.organization_locations where id = p_id;
  perform app_private.require(v_org is not null and app_private.has_org_role(v_org, array['owner','admin','dispatcher']), 'address not found', 'P0002');
  delete from public.organization_locations where id = p_id;
end; $$;
revoke all on function public.save_organization_location(uuid, jsonb), public.delete_organization_location(uuid) from public, anon;
grant execute on function public.save_organization_location(uuid, jsonb), public.delete_organization_location(uuid) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- B91 the recipient can leave a note for the courier through the tracking link
------------------------------------------------------------------------------------------------------------------------
alter table public.delivery_orders add column recipient_note text check (length(recipient_note) <= 300);
insert into app_private.rate_limit_policies values ('recipient_note_token', 10, 3600, 'recipient notes per tracking token per hour');

create function app_private.recipient_note_open(p_status text) returns boolean language sql immutable set search_path = '' as $$
  select p_status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff')
$$;
create function public.submit_recipient_note(p_token text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid := app_private.tracking_order(p_token); d public.delivery_orders;
begin
  perform app_private.require(v_order is not null, 'tracking link invalid or expired', '22023');
  perform app_private.require(length(trim(coalesce(p_note, ''))) between 3 and 300, 'write a note of 3 to 300 characters', '22023');
  select * into d from public.delivery_orders where id = v_order for update;
  perform app_private.require(app_private.recipient_note_open(d.status), 'this delivery can no longer be changed', '22023');
  update public.delivery_orders set recipient_note = trim(p_note) where id = v_order;
  perform app_private.audit(d.organization_id, 'order.recipient_note', 'delivery_order', v_order::text);    -- never the text
end; $$;
revoke all on function public.submit_recipient_note(text, text) from public;
grant execute on function public.submit_recipient_note(text, text) to anon, authenticated;

-- An erasure pseudonymizes the order (decide_erasure); the note goes with it.
create function app_private.erase_recipient_note() returns trigger language plpgsql set search_path = '' as $$
begin new.recipient_note := null; return new; end; $$;
create trigger delivery_orders_erase_note before update of recipient_name on public.delivery_orders for each row
  when (new.recipient_name = 'Erased' and new.recipient_note is not null) execute function app_private.erase_recipient_note();

-- Unchanged except note_open and note_left. The note itself is not returned: the link can be forwarded.
create or replace function public.get_tracking(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_order uuid := app_private.tracking_order(p_token); d public.delivery_orders;
begin
  if v_order is null then return null; end if;
  select * into d from public.delivery_orders where id = v_order;
  return jsonb_build_object(
    'reference', left(d.id::text, 8),
    'merchant', (select o.name from public.organizations o where o.id = d.organization_id),
    'status', d.status,
    'window_start', d.window_start, 'window_end', d.window_end,
    'dropoff_area', d.dropoff_postal_code,
    'timeline', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.created_at) order by e.id)
                            from public.order_events e where e.order_id = d.id and e.event = 'status_changed'
                             and e.to_status not in ('draft','quoted')), '[]'::jsonb),
    'note_open', app_private.recipient_note_open(d.status), 'note_left', d.recipient_note is not null,
    'feedback_open', d.status in ('delivered','settlement_pending','settled','closed')
                     and not exists (select 1 from public.delivery_feedback f where f.order_id = d.id));
end; $$;

-- B91 PINs now have a screen, so they need an unpredictable source (random() is not one). Otherwise unchanged.
create or replace function public.issue_delivery_pin(p_order uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pin text := lpad((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint % 10000)::text, 4, '0');
begin
  select * into v_o from public.delivery_orders where id = p_order;
  perform app_private.require(found and app_private.order_actor_scopes(v_o) && array['merchant','customer','system','ops'], 'order not found', 'P0002');
  perform app_private.require(coalesce((v_o.proof_policy->>'pin')::boolean, false), 'order does not require a PIN', '22023');
  insert into app_private.delivery_pins (order_id, pin_hash) values (p_order, encode(sha256(convert_to(p_order || ':' || v_pin, 'UTF8')), 'hex'))
  on conflict (order_id) do update set pin_hash = excluded.pin_hash, attempts = 0, locked = false, issued_at = now();
  return v_pin;
end; $$;
