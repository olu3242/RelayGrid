-- B106-B115: quote privacy, customer updates, alerts outside the app, denser routes, automatic dispatch with limits,
-- card payments, screening and payouts in provider TEST mode. Everything new is switched off until an owner turns it on.

-- ---------------------------------------------------------------- B106: what RelayGrid pays and keeps is staff-only
drop policy order_quotes_read on public.order_quotes;
create policy order_quotes_read on public.order_quotes for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']) and exists (select 1 from public.delivery_orders o where o.id = order_quotes.order_id));

-- Couriers keep their own routes and offers, without the money RelayGrid earns on them. New columns are hidden until granted here.
do $$
declare v_cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into v_cols from information_schema.columns
   where table_schema = 'public' and table_name = 'routes' and column_name not in ('revenue_cents','variable_costs_cents','economic_detail','plan');
  execute 'revoke select on public.routes from authenticated';
  execute format('grant select (%s) on public.routes to authenticated', v_cols);
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into v_cols from information_schema.columns
   where table_schema = 'public' and table_name = 'route_offers' and column_name not in ('economics','acceptance_economics');
  execute 'revoke select on public.route_offers from authenticated';
  execute format('grant select (%s) on public.route_offers to authenticated', v_cols);
end $$;

create function public.route_margins() returns table (route_id uuid, revenue_cents int, variable_costs_cents int, contribution_cents int, reasons text[])
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  return query select r.id, r.revenue_cents, r.variable_costs_cents, r.revenue_cents - coalesce(r.courier_pay_cents, r.target_courier_pay_cents) - r.variable_costs_cents,
    (select array_agg(x) from jsonb_array_elements_text(r.economic_detail->'reasons') x) from public.routes r;
end; $$;

-- The courier's side of an open offer: miles, minutes, their own costs and net. Named keys only.
create function public.my_offer_breakdowns() returns table (offer_id uuid, economics jsonb)
language sql stable security definer set search_path = '' as $$
  select o.id, jsonb_build_object(
    'breakdown', case when o.economics ? 'breakdown' then (select jsonb_object_agg(k, o.economics->'breakdown'->k) from unnest(array['loaded_miles','pickup_travel_miles','between_stops_empty_miles',
      'attributable_return_miles','merchant_wait_minutes','delivery_service_minutes','courier_expenses_cents']) k) end,
    'measures', case when o.economics ? 'measures' then (select jsonb_object_agg(k, o.economics->'measures'->k) from unnest(array['binding','est_net_per_engaged_hour_cents',
      'est_net_per_working_hour_incl_attributable_return_cents']) k) end)
    from public.route_offers o where o.courier_user_id = (select auth.uid()) and o.status = 'open' and app_private.current_user_active();
$$;

-- ---------------------------------------------------------------- Switches: one list, one way to change them, always audited
insert into app_private.settings (key, value) values
  ('switch.customer_updates', 'false'), ('switch.alert_messages', 'false'), ('switch.denser_routes', 'false'),
  ('switch.card_payments_test', 'false'), ('switch.screening_test', 'false'), ('switch.payouts_test', 'false'),
  ('alert_contact', '{}'),
  ('dispatch_limits', '{"from": "07:00", "until": "20:00", "max_offers_per_hour": 12, "max_open_offers": 6, "max_pay_cents": 6000}')
on conflict (key) do nothing;

create function app_private.switch_on(p_key text) returns boolean language sql stable security definer set search_path = '' as $$
  select case when p_key = 'automatic_dispatch' then app_private.setting('capacity_dispatch_mode') = '"auto"'
              else coalesce(app_private.setting('switch.' || p_key) = 'true', false) end $$;

create function public.set_switch(p_key text, p_on boolean, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before boolean := app_private.switch_on(p_key); v_setting text := case when p_key = 'automatic_dispatch' then 'capacity_dispatch_mode' else 'switch.' || p_key end;
begin
  perform app_private.require(p_key in ('customer_updates','alert_messages','denser_routes','automatic_dispatch','card_payments_test','screening_test','payouts_test') and p_on is not null,
    'unknown switch', '22023');
  -- anyone who runs operations may stop something; only an owner or admin may start it
  perform app_private.require(app_private.is_platform_role(case when p_on then array['owner','admin'] else array['owner','admin','dispatcher'] end), 'platform owner/admin only');
  if p_on then perform app_private.assert_privileged_session(); end if;
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  insert into app_private.settings values (v_setting, case when p_key = 'automatic_dispatch' then to_jsonb(case when p_on then 'auto' else 'off' end) else to_jsonb(p_on) end, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform app_private.audit(app_private.platform_org_id(), 'switch.changed', 'setting', p_key, jsonb_build_object('on', v_before), jsonb_build_object('on', p_on, 'reason', trim(p_reason)));
end; $$;

create function public.set_alert_contact(p_email text, p_phone text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_email text := nullif(lower(trim(coalesce(p_email, ''))), ''); v_phone text := app_private.e164(p_phone);
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(v_email is null or v_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'enter a valid email address', '22023');
  perform app_private.require(nullif(trim(coalesce(p_phone, '')), '') is null or v_phone is not null, 'enter a valid phone number', '22023');
  insert into app_private.settings values ('alert_contact', jsonb_strip_nulls(jsonb_build_object('email', v_email, 'phone', v_phone)), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform app_private.audit(app_private.platform_org_id(), 'alert_contact.changed', 'setting', 'alert_contact', null, jsonb_build_object('email', v_email is not null, 'phone', v_phone is not null));
end; $$;

create function app_private.e164(p text) returns text language sql immutable set search_path = '' as $$
  select case when length(d) = 10 then '+1' || d when length(d) = 11 and d like '1%' then '+' || d when trim(p) like '+%' and length(d) between 8 and 15 then '+' || d end
    from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') d) x $$;

-- ---------------------------------------------------------------- B107/B108: messages that leave the app
create table public.recipient_contacts (
  order_id uuid primary key references public.delivery_orders(id),
  email text check (length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  sms boolean not null default false,
  recorded_by uuid references auth.users(id), recorded_at timestamptz not null default now(), stopped_at timestamptz,
  check (email is not null or sms));
create index recipient_contacts_recorded_by_fk_idx on public.recipient_contacts (recorded_by);
create table app_private.contact_suppressions (contact_hash bytea primary key, at timestamptz not null default now());

-- No address and no text is stored here: both are read from the order when the message is sent, so erasing them is enough.
create table public.outbound_messages (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('recipient_update','alert','test')),
  channel text not null check (channel in ('email','sms')),
  template text not null check (length(template) <= 60),
  order_id uuid references public.delivery_orders(id), alert_id uuid references public.ops_alerts(id),
  dedupe_key text not null unique check (length(dedupe_key) <= 200),
  status text not null default 'queued' check (status in ('queued','sending','sent','failed','cancelled')),
  attempts int not null default 0, next_attempt_at timestamptz not null default now(), claimed_at timestamptz,
  provider text, provider_ref text, error text check (length(error) <= 300),
  created_at timestamptz not null default now(), sent_at timestamptz,
  check ((kind = 'recipient_update') = (order_id is not null)), check ((kind = 'alert') = (alert_id is not null)));
create index outbound_messages_due_idx on public.outbound_messages (next_attempt_at) where status in ('queued','sending');
create index outbound_messages_order_id_fk_idx on public.outbound_messages (order_id);
create index outbound_messages_alert_id_fk_idx on public.outbound_messages (alert_id);

alter table public.recipient_contacts enable row level security;
alter table public.outbound_messages enable row level security;
alter table app_private.contact_suppressions enable row level security;
revoke all on public.recipient_contacts, public.outbound_messages from anon, authenticated;
grant select on public.recipient_contacts, public.outbound_messages to authenticated, service_role;
create policy recipient_contacts_read on public.recipient_contacts for select to authenticated using (app_private.can_manage_order(order_id));
create policy outbound_messages_read on public.outbound_messages for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher']) or (order_id is not null and app_private.can_manage_order(order_id)));

create function app_private.contact_hash(p text) returns bytea language sql immutable set search_path = '' as $$ select extensions.digest(lower(trim(p)), 'sha256') $$;

create function public.set_recipient_contact(p_order uuid, p_email text, p_sms boolean, p_agreed boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare d public.delivery_orders; v_email text := nullif(lower(trim(coalesce(p_email, ''))), ''); v_phone text;
begin
  perform app_private.require(app_private.can_manage_order(p_order), 'not permitted');
  select * into d from public.delivery_orders where id = p_order;
  if v_email is null and not coalesce(p_sms, false) then
    delete from public.recipient_contacts where order_id = p_order;
    perform app_private.audit(d.organization_id, 'recipient_updates.removed', 'delivery_order', p_order::text);
    return;
  end if;
  perform app_private.require(coalesce(p_agreed, false), 'confirm that the recipient agreed to get updates', '22023');
  perform app_private.require(v_email is null or v_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'enter a valid email address', '22023');
  v_phone := app_private.e164(d.recipient_phone);
  perform app_private.require(not coalesce(p_sms, false) or v_phone is not null, 'the recipient phone number cannot receive texts', '22023');
  perform app_private.require(not exists (select 1 from app_private.contact_suppressions s where s.contact_hash in (app_private.contact_hash(v_email), case when p_sms then app_private.contact_hash(v_phone) end)),
    'this recipient asked not to get updates', '22023');
  insert into public.recipient_contacts (order_id, email, sms, recorded_by) values (p_order, v_email, coalesce(p_sms, false), (select auth.uid()))
  on conflict (order_id) do update set email = excluded.email, sms = excluded.sms, recorded_by = excluded.recorded_by, recorded_at = now(), stopped_at = null;
  perform app_private.audit(d.organization_id, 'recipient_updates.agreed', 'delivery_order', p_order::text, null, jsonb_build_object('email', v_email is not null, 'sms', coalesce(p_sms, false)));
end; $$;

-- The recipient stops updates from the tracking page; the choice covers later deliveries to the same address or number too.
create function public.stop_recipient_updates(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_order uuid := app_private.tracking_order(p_token); c public.recipient_contacts;
begin
  perform app_private.require(v_order is not null, 'tracking link invalid or expired', '22023');
  select * into c from public.recipient_contacts where order_id = v_order for update;
  if not found then return; end if;
  insert into app_private.contact_suppressions (contact_hash)
  select h from (values (case when c.email is not null then app_private.contact_hash(c.email) end),
    (case when c.sms then app_private.contact_hash(app_private.e164((select recipient_phone from public.delivery_orders where id = v_order))) end)) x(h) where h is not null
  on conflict do nothing;
  update public.recipient_contacts set stopped_at = now() where order_id = v_order;
  update public.outbound_messages set status = 'cancelled', error = 'the recipient stopped updates' where order_id = v_order and status = 'queued';
  perform app_private.audit((select organization_id from public.delivery_orders where id = v_order), 'recipient_updates.stopped', 'delivery_order', v_order::text);
end; $$;

create function app_private.erase_recipient_contact() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.recipient_contacts where order_id = new.id;
  update public.outbound_messages set status = 'cancelled', error = 'contact details erased' where order_id = new.id and status = 'queued';
  return null;
end; $$;
create trigger delivery_orders_erase_contact after update of recipient_name on public.delivery_orders for each row
  when (new.recipient_name = 'Erased') execute function app_private.erase_recipient_contact();

-- The agreement to get texts was for that number, not for a new one.
create function app_private.drop_text_consent() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.recipient_contacts where order_id = new.id and sms and email is null;
  update public.recipient_contacts set sms = false where order_id = new.id and sms;
  return null;
end; $$;
create trigger delivery_orders_text_consent after update of recipient_phone on public.delivery_orders for each row
  when (app_private.e164(old.recipient_phone) is distinct from app_private.e164(new.recipient_phone)) execute function app_private.drop_text_consent();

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
    'updates_on', exists (select 1 from public.recipient_contacts c where c.order_id = d.id and c.stopped_at is null),
    'feedback_open', d.status in ('delivered','settlement_pending','settled','closed')
                     and not exists (select 1 from public.delivery_feedback f where f.order_id = d.id));
end; $$;

create function public.queue_recipient_updates(p_order uuid, p_status text, p_event text) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('customer_updates') or p_status not in ('confirmed','picked_up','delivered','failed') then return 0; end if;
  insert into public.outbound_messages (kind, channel, template, order_id, dedupe_key)
  select 'recipient_update', x.ch, p_status, p_order, format('order:%s:%s:%s:%s', p_order, p_status, p_event, x.ch)
    from public.recipient_contacts c cross join lateral (values ('email', c.email is not null), ('sms', c.sms)) x(ch, wanted)
   where c.order_id = p_order and c.stopped_at is null and x.wanted
  on conflict (dedupe_key) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

-- A critical alert, or a past outage, is sent once to the on-call contact, and once more after an hour if nobody reacted.
create function public.queue_alert_messages() returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int; c jsonb := coalesce(app_private.setting('alert_contact'), '{}');
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('alert_messages') then return 0; end if;
  insert into public.outbound_messages (kind, channel, template, alert_id, dedupe_key)
  select 'alert', x.ch, case when r.again then 'alert_reminder' else 'alert' end, a.id, format('alert:%s:%s:%s', a.id, r.again, x.ch)
    from public.ops_alerts a cross join (values ('email','email'), ('sms','phone')) x(ch, field) cross join (values (false), (true)) r(again)
   where (a.severity = 'critical' or a.rule = 'worker_outage') and a.status = 'open' and c ? x.field and (not r.again or exists (select 1 from public.outbound_messages m where m.alert_id = a.id and m.template = 'alert' and m.created_at < now() - interval '1 hour'))
  on conflict (dedupe_key) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

create function public.queue_test_message() returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int; c jsonb := coalesce(app_private.setting('alert_contact'), '{}');
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.require(app_private.switch_on('alert_messages'), 'turn on alert messages first', '22023');
  insert into public.outbound_messages (kind, channel, template, dedupe_key)
  select 'test', x.ch, 'test', format('test:%s:%s', to_char(now(), 'YYYYMMDDHH24MI'), x.ch) from (values ('email','email'), ('sms','phone')) x(ch, field) where c ? x.field   -- one a minute
  on conflict (dedupe_key) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

/* What to send now, with the address and a fresh tracking link. An email interrupted halfway is sent again (the provider
   drops the copy by its key); a text is not, because that provider has no such key. */
create function public.claim_outbound(p_limit int default 20) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.outbound_messages; d public.delivery_orders; c public.recipient_contacts; a public.ops_alerts; v_to text; v_stop text; v_token text; v_out jsonb := '[]';
        v_contact jsonb := coalesce(app_private.setting('alert_contact'), '{}'); v_local timestamp := now() at time zone 'America/Chicago';
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.outbound_messages set status = case channel when 'email' then 'queued' else 'failed' end, error = case channel when 'sms' then 'interrupted while sending; not sent again' end
   where status = 'sending' and claimed_at < now() - interval '10 minutes';
  for m in select * from public.outbound_messages where status = 'queued' and next_attempt_at <= now() order by created_at limit least(p_limit, 100) for update skip locked loop
    v_to := null; v_stop := null; v_token := null; d := null; a := null;
    if m.kind = 'recipient_update' then
      select * into d from public.delivery_orders where id = m.order_id;
      select * into c from public.recipient_contacts where order_id = m.order_id and stopped_at is null;
      v_to := case m.channel when 'email' then c.email else case when c.sms then app_private.e164(d.recipient_phone) end end;
      v_stop := case when not app_private.switch_on('customer_updates') then 'customer updates are switched off' when v_to is null then 'no contact to send to'
                     when exists (select 1 from app_private.contact_suppressions s where s.contact_hash = app_private.contact_hash(v_to)) then 'the recipient stopped updates'
                     when m.created_at < now() - interval '12 hours' then 'too old to be news' end;
      if v_stop is null and m.channel = 'sms' and v_local::time not between '08:00' and '21:00' then    -- no texts at night
        update public.outbound_messages set next_attempt_at = (v_local::date + case when v_local::time > '21:00' then 1 else 0 end + time '08:00') at time zone 'America/Chicago' where id = m.id;
        continue;
      end if;
      -- a merchant who turned the links off meant it: the update then goes without one
      if v_stop is null and not exists (select 1 from app_private.tracking_links l where l.order_id = d.id and l.revoked_at is not null) then
        v_token := encode(extensions.gen_random_bytes(24), 'hex');
        insert into app_private.tracking_links (order_id, token_hash, expires_at) values (d.id, extensions.digest(v_token, 'sha256'), greatest(now(), d.window_end) + interval '72 hours');
      end if;
    else
      v_to := v_contact ->> case m.channel when 'email' then 'email' else 'phone' end;
      select * into a from public.ops_alerts where id = m.alert_id;
      v_stop := case when not app_private.switch_on('alert_messages') then 'alert messages are switched off' when v_to is null then 'no contact to send to'
                     when m.kind = 'alert' and a.status = 'resolved' and a.rule <> 'worker_outage' then 'cleared before it was sent' end;
    end if;
    if v_stop is not null then
      update public.outbound_messages set status = 'cancelled', error = v_stop where id = m.id;
      continue;
    end if;
    update public.outbound_messages set status = 'sending', attempts = attempts + 1, claimed_at = now(), error = null where id = m.id;
    v_out := v_out || jsonb_build_object('id', m.id, 'kind', m.kind, 'channel', m.channel, 'template', m.template, 'to', v_to, 'token', v_token,
      'merchant', (select o.name from public.organizations o where o.id = d.organization_id), 'reference', left(d.id::text, 8), 'window_end', d.window_end, 'alert', a.summary);
  end loop;
  return v_out;
end; $$;

create function public.finish_outbound(p_id uuid, p_ok boolean, p_provider text, p_ref text, p_error text, p_retry boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.outbound_messages set provider = p_provider, provider_ref = coalesce(left(p_ref, 120), provider_ref), error = case when not p_ok then left(p_error, 300) end, sent_at = case when p_ok then now() end,
         status = case when p_ok then 'sent' when p_retry and attempts < 5 then 'queued' else 'failed' end, next_attempt_at = now() + make_interval(mins => (array[1, 5, 15, 60, 60])[least(attempts, 5)])
   where id = p_id and status = 'sending' returning status into v_status;
  return v_status;
end; $$;

-- ---------------------------------------------------------------- B110: automatic dispatch stays inside limits
create function public.set_dispatch_limits(p jsonb, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb := app_private.setting('dispatch_limits'); v jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'write a short reason', '22023');
  perform app_private.require(p->>'from' ~ '^([01]\d|2[0-3]):[0-5]\d$' and p->>'until' ~ '^([01]\d|2[0-3]):[0-5]\d$' and p->>'from' < p->>'until', 'the start must be before the end', '22023');
  perform app_private.require((p->>'max_offers_per_hour')::int between 1 and 200 and (p->>'max_open_offers')::int between 1 and 100 and (p->>'max_pay_cents')::int between 500 and 50000,
    'limits out of range: 1-200 offers an hour, 1-100 open offers, $5-$500 a route', '22023');
  v := jsonb_build_object('from', p->>'from', 'until', p->>'until', 'max_offers_per_hour', (p->>'max_offers_per_hour')::int, 'max_open_offers', (p->>'max_open_offers')::int, 'max_pay_cents', (p->>'max_pay_cents')::int);
  insert into app_private.settings values ('dispatch_limits', v, now()) on conflict (key) do update set value = excluded.value, updated_at = now();
  perform app_private.audit(app_private.platform_org_id(), 'dispatch_limits.changed', 'setting', 'dispatch_limits', v_before, v || jsonb_build_object('reason', trim(p_reason)));
end; $$;

-- Why the system may not send an offer by itself right now; null means it may. An offer with no person behind it is an automatic one.
create function app_private.auto_dispatch_block(p_pay int default null) returns text
language plpgsql stable security definer set search_path = '' as $$
declare l jsonb := app_private.setting('dispatch_limits'); v_time text := to_char(now() at time zone 'America/Chicago', 'HH24:MI'); v_alert text; v_n int;
begin
  if not app_private.switch_on('automatic_dispatch') then return 'it is switched off'; end if;
  if v_time < l->>'from' or v_time > l->>'until' then return format('outside its hours (%s to %s)', l->>'from', l->>'until'); end if;
  select summary into v_alert from public.ops_alerts where severity = 'critical' and status <> 'resolved' order by opened_at limit 1;
  if v_alert is not null then return 'a critical alert is open: ' || v_alert; end if;
  select count(*) into v_n from public.route_offers where created_by is null and created_at > now() - interval '1 hour';
  if v_n >= (l->>'max_offers_per_hour')::int then return format('%s automatic offers in the last hour (limit %s)', v_n, l->>'max_offers_per_hour'); end if;
  select count(*) into v_n from public.route_offers where status = 'open' and expires_at > now();
  if v_n >= (l->>'max_open_offers')::int then return format('%s offers are already open (limit %s)', v_n, l->>'max_open_offers'); end if;
  if p_pay > (l->>'max_pay_cents')::int then return format('pay $%s is above the automatic limit of $%s: a person must offer it', round(p_pay / 100.0, 2), round((l->>'max_pay_cents')::int / 100.0, 2)); end if;
  return null;
end; $$;

create function public.auto_dispatch_check(p_pay int default null) returns text
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform pg_advisory_xact_lock(hashtext('relaygrid:auto_dispatch'));         -- two workers cannot both take the last place
  return app_private.auto_dispatch_block(p_pay);
end; $$;

-- Orders left waiting (to combine, or for a free courier) are looked at again every ten minutes, not only when something happens.
create function public.replan_waiting_orders() returns int
language plpgsql security definer set search_path = '' as $$
declare t uuid; v_n int := 0;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not app_private.switch_on('automatic_dispatch') then return 0; end if;
  for t in select distinct o.territory_id from public.delivery_orders o where o.status = 'ready_for_pickup' and o.route_id is null and o.territory_id is not null
            and not exists (select 1 from public.replan_requests r where r.territory_id = o.territory_id and (r.status in ('pending','processing') or r.last_reason_at > now() - interval '10 minutes')) loop
    perform app_private.request_replan(t, 'orders_waiting'); v_n := v_n + 1;
  end loop;
  return v_n;
end; $$;

-- What a signed-in person's screens may offer: on or off, nothing else.
create function public.features_on() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_object_agg(k, app_private.switch_on(k)) from unnest(array['customer_updates','card_payments_test','screening_test','payouts_test']) k $$;

create function public.control_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform operations only');
  return jsonb_build_object(
    'on', (select jsonb_object_agg(k, app_private.switch_on(k)) from unnest(array['customer_updates','alert_messages','denser_routes','automatic_dispatch','card_payments_test','screening_test','payouts_test']) k),
    'limits', app_private.setting('dispatch_limits'), 'dispatch_block', app_private.auto_dispatch_block(),
    'automatic_offers_last_hour', (select count(*) from public.route_offers where created_by is null and created_at > now() - interval '1 hour'),
    'alert_contact', case when app_private.is_platform_staff() then app_private.setting('alert_contact') else '{}' end);
end; $$;

-- ---------------------------------------------------------------- B111: a merchant pays an invoice by card (provider test mode)
alter table public.provider_event_inbox drop constraint provider_event_inbox_provider_check, add constraint provider_event_inbox_provider_check check (provider in ('simulated','stripe_test','checkr_test'));
alter table public.provider_event_inbox drop constraint provider_event_inbox_target_kind_check, add constraint provider_event_inbox_target_kind_check check (target_kind in ('payment','payout','invoice','payout_account','screening'));
alter table public.journal_entries add column invoice_id uuid references public.merchant_invoices(id);
create index journal_entries_invoice_id_fk_idx on public.journal_entries (invoice_id);

create table public.invoice_payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.merchant_invoices(id), organization_id uuid not null references public.organizations(id),
  provider text not null default 'stripe_test' check (provider = 'stripe_test'),
  session_ref text unique, payment_ref text unique, amount_cents int not null check (amount_cents >= 50), refunded_cents int not null default 0 check (refunded_cents between 0 and amount_cents),
  status text not null default 'created' check (status in ('created','open','paid','failed','expired')),
  started_by uuid references auth.users(id), created_at timestamptz not null default now(), paid_at timestamptz);
create unique index invoice_payments_one_open on public.invoice_payments (invoice_id) where status in ('created','open');
create index invoice_payments_invoice_id_fk_idx on public.invoice_payments (invoice_id);
create index invoice_payments_organization_id_fk_idx on public.invoice_payments (organization_id);
create index invoice_payments_started_by_fk_idx on public.invoice_payments (started_by);
alter table public.invoice_payments enable row level security;
revoke all on public.invoice_payments from anon, authenticated;
grant select on public.invoice_payments to authenticated, service_role;
create policy invoice_payments_read on public.invoice_payments for select to authenticated
  using (app_private.has_org_role(organization_id, array['owner','admin','finance']) or app_private.is_platform_role(array['owner','admin','finance']));

create or replace view public.merchant_receivables with (security_invoker = true) as
 select i.id as invoice_id, i.organization_id, i.invoice_number, i.period_start, i.period_end, i.total_cents, i.due_on, i.status, i.simulated,
    coalesce(c.collected, 0::numeric)::bigint as collected_cents,
    (case when i.status = 'void' then 0::numeric else greatest(i.total_cents::numeric - coalesce(c.collected, 0::numeric), 0::numeric) end)::bigint as outstanding_cents,
    greatest(current_date - i.due_on, 0) as days_past_due,
    case when i.status = 'void' then 'void'
         when i.total_cents::numeric - coalesce(c.collected, 0::numeric) <= 0::numeric then 'paid'
         when current_date <= i.due_on then 'current'
         when current_date - i.due_on <= 30 then '1-30'
         when current_date - i.due_on <= 60 then '31-60'
         else '60+' end as aging_bucket
   from public.merchant_invoices i
   left join lateral (select sum(-l.amount_cents) as collected from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
          where l.account_code = '1100' and l.organization_id = i.organization_id and e.kind = 'payment_received'
            and (e.invoice_id = i.id or (e.invoice_id is null and l.amount_cents < 0 and e.order_id in (select x.order_id from public.merchant_invoice_lines x where x.invoice_id = i.id)))) c on true;

create function public.begin_invoice_payment(p_invoice uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare i public.merchant_invoices; v_owed bigint; p public.invoice_payments;
begin
  perform app_private.require(app_private.switch_on('card_payments_test') and app_private.setting('payments_mode') = '"simulation"', 'card payment is not available yet', '55000');
  select * into i from public.merchant_invoices where id = p_invoice for update;
  perform app_private.require(found and app_private.has_org_role(i.organization_id, array['owner','admin','finance']), 'invoice not found', 'P0002');
  select outstanding_cents into v_owed from public.merchant_receivables where invoice_id = p_invoice;
  perform app_private.require(i.status = 'issued' and v_owed >= 50, 'nothing is left to pay on this invoice', '22023');
  update public.invoice_payments set status = 'expired' where invoice_id = p_invoice and status in ('created','open') and (created_at < now() - interval '50 minutes' or amount_cents <> v_owed);
  select * into p from public.invoice_payments where invoice_id = p_invoice and status in ('created','open');
  if not found then
    insert into public.invoice_payments (invoice_id, organization_id, amount_cents, started_by) values (p_invoice, i.organization_id, v_owed, (select auth.uid())) returning * into p;
    perform app_private.audit(i.organization_id, 'invoice.payment_started', 'merchant_invoice', p_invoice::text, null, jsonb_build_object('payment', p.id, 'amount_cents', p.amount_cents, 'test', true));
  end if;
  return jsonb_build_object('id', p.id, 'amount_cents', p.amount_cents, 'invoice_number', i.invoice_number, 'started_at', p.created_at);
end; $$;

create function public.attach_invoice_session(p_id uuid, p_session text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.invoice_payments set session_ref = coalesce(p_session, session_ref), status = case when p_session is null then 'failed' else 'open' end where id = p_id and status in ('created','open');
end; $$;

-- ---------------------------------------------------------------- B112: screening and payouts in provider test mode
alter table public.screening_checks drop constraint screening_checks_provider_check, add constraint screening_checks_provider_check check (provider in ('simulated','checkr_test'));
alter table public.screening_checks drop constraint screening_checks_status_check, add constraint screening_checks_status_check
  check (status in ('REQUESTED','SIMULATED_CLEAR','SIMULATED_CONSIDER','TEST_CLEAR','TEST_CONSIDER','WITHDRAWN','EXPIRED') and (status not like 'TEST%' or (provider = 'checkr_test' and expires_on is not null)));
alter table public.screening_checks add column provider_ref text;
create unique index screening_checks_provider_ref on public.screening_checks (provider, provider_ref);
alter table public.payout_instructions drop constraint payout_instructions_provider_check, add constraint payout_instructions_provider_check check (provider in ('simulated','stripe_test'));
create table public.courier_payout_accounts (
  courier_user_id uuid primary key references auth.users(id), provider text not null default 'stripe_test' check (provider = 'stripe_test'),
  account_ref text not null unique, ready boolean not null default false, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
alter table public.courier_payout_accounts enable row level security;
revoke all on public.courier_payout_accounts from anon, authenticated;
grant select on public.courier_payout_accounts to authenticated, service_role;
create policy courier_payout_accounts_read on public.courier_payout_accounts for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','finance']));

-- A test result never counts as a background check. It only lets a TEST payout through, where no money exists.
create or replace function app_private.courier_screening_ok(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app_private.setting('payments_mode') = '"simulation"' and exists (select 1 from public.screening_checks s where s.courier_user_id = p_user and s.expires_on >= current_date
    and (s.status = 'SIMULATED_CLEAR' or (s.status = 'TEST_CLEAR' and app_private.switch_on('payouts_test'))))
$$;

create or replace function public.withdraw_screening_consent(p_check uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.screening_checks set status = 'WITHDRAWN', updated_at = now()
   where id = p_check and courier_user_id = (select auth.uid()) and status in ('REQUESTED','SIMULATED_CLEAR','SIMULATED_CONSIDER','TEST_CLEAR','TEST_CONSIDER');
  perform app_private.require(found, 'screening not found', '22023');
  perform app_private.audit(null, 'screening.withdrawn', 'screening_check', p_check::text, null, null);
end; $$;

create function public.attach_screening(p_check uuid, p_ref text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform app_private.require(app_private.switch_on('screening_test'), 'provider screening is switched off', '55000');
  update public.screening_checks set provider = 'checkr_test', provider_ref = p_ref, updated_at = now() where id = p_check and status = 'REQUESTED';
  perform app_private.require(found, 'no open screening request (consent missing or withdrawn)', '22023');
end; $$;

create function public.save_payout_account(p_courier uuid, p_ref text) returns text
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform app_private.require(app_private.switch_on('payouts_test') and exists (select 1 from public.courier_profiles where user_id = p_courier), 'payout accounts are switched off', '55000');
  insert into public.courier_payout_accounts (courier_user_id, account_ref) values (p_courier, p_ref) on conflict (courier_user_id) do nothing;
  perform app_private.audit(null, 'payout_account.created', 'courier', p_courier::text, null, '{"test": true}');
  return (select account_ref from public.courier_payout_accounts where courier_user_id = p_courier);
end; $$;

-- Approved payouts whose courier finished the provider's own set-up. `attempt` changes after a failure, so a retry is a new request.
create function public.due_test_payouts(p_limit int default 10) returns table (id uuid, amount_cents int, account_ref text, attempt int)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  return query select p.id, p.amount_cents, a.account_ref, (select count(*)::int from public.payout_state_events e where e.payout_id = p.id and e.to_state = 'SUBMITTED')
    from public.payout_instructions p join public.courier_payout_accounts a on a.courier_user_id = p.courier_user_id and a.ready
   where p.status = 'APPROVED' and app_private.switch_on('payouts_test') order by p.approved_at limit least(p_limit, 50);
end; $$;

create function public.record_test_payout(p_id uuid, p_transfer text, p_error text, p_attempt int) returns text
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  select * into v from public.payout_instructions where id = p_id for update;
  if v.status is distinct from 'APPROVED' then return v.status; end if;                     -- another worker recorded it
  update public.payout_instructions set provider = 'stripe_test', provider_ref = p_transfer where id = p_id;
  perform public.apply_payout_event(p_id, 'SUBMITTED', format('stripe_test:%s:%s:submitted', p_id, p_attempt), 'sent to the provider (test mode)');
  if p_transfer is null then perform public.apply_payout_event(p_id, 'FAILED', format('stripe_test:%s:%s:failed', p_id, p_attempt), left(p_error, 200)); end if;
  return (select status from public.payout_instructions where id = p_id);
end; $$;

/* Every signed provider test event ends here once. 'retry' = what it refers to is not there yet: the provider is asked to send it again. */
create function public.receive_test_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_provider text := p->>'provider'; v_kind text := p->>'kind'; v_target uuid := nullif(p->>'target', '')::uuid; v_amount bigint := (p->>'amount_cents')::bigint;
        ip public.invoice_payments; i public.merchant_invoices; s public.screening_checks; po public.payout_instructions; v_ev bigint; v_problem text; v_post bigint := 0; v_owed bigint; v_entry uuid; v_what text;
begin
  perform app_private.require((select auth.uid()) is null, 'provider events are received by the service only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'provider test events are not accepted now', '55000');
  perform app_private.require(v_provider in ('stripe_test','checkr_test') and length(p->>'id') between 3 and 200, 'unknown provider event', '22023');
  if exists (select 1 from public.provider_event_inbox where provider = v_provider and provider_event_id = p->>'id') then return '{"status": "duplicate"}'; end if;

  if v_kind like 'invoice_%' then
    v_what := 'invoice';
    if v_kind = 'invoice_disputed' then                                -- a dispute names the charge, not our payment
      select id into v_target from public.invoice_payments where payment_ref = p->>'payment_ref';
      if v_target is null then return '{"status": "ignored"}'; end if;
    end if;
    select * into ip from public.invoice_payments where id = v_target for update;
    if not found then v_problem := 'no such invoice payment';
    elsif v_kind in ('invoice_refunded','invoice_disputed') and ip.status <> 'paid' then return '{"status": "retry"}';
    elsif p->>'currency' is distinct from 'usd' and v_kind in ('invoice_paid','invoice_refunded') then v_problem := 'not in US dollars';
    elsif v_kind = 'invoice_paid' and (ip.session_ref is distinct from p->>'ref' or ip.amount_cents <> v_amount) then v_problem := format('expected %s for session %s', ip.amount_cents, ip.session_ref);
    elsif v_kind = 'invoice_paid' and ip.status <> 'paid' then
      select * into i from public.merchant_invoices where id = ip.invoice_id for update;
      select outstanding_cents into v_owed from public.merchant_receivables where invoice_id = i.id;
      if v_owed < ip.amount_cents then v_problem := 'paid, but the invoice no longer owed this much: refund the difference at the provider'; end if;
      update public.invoice_payments set status = 'paid', paid_at = now(), payment_ref = p->>'payment_ref' where id = ip.id;
      v_post := ip.amount_cents;
    elsif v_kind = 'invoice_failed' then update public.invoice_payments set status = 'failed' where id = ip.id and status in ('created','open');
    elsif v_kind = 'invoice_expired' then update public.invoice_payments set status = 'expired' where id = ip.id and status in ('created','open');
    elsif v_kind = 'invoice_refunded' then
      if v_amount not between 0 and ip.amount_cents then v_problem := 'refund is larger than the payment';
      elsif v_amount > ip.refunded_cents then v_post := ip.refunded_cents - v_amount; update public.invoice_payments set refunded_cents = v_amount where id = ip.id; end if;
    elsif v_kind = 'invoice_disputed' then v_problem := 'the card holder disputed this payment: answer it at the provider';
    end if;
    if v_post <> 0 then
      insert into public.journal_entries (idempotency_key, kind, memo, invoice_id, simulated) values (format('invoice_payment:%s:%s', ip.id, p->>'id'), 'payment_received',
        case when v_post > 0 then 'invoice paid by card (provider test mode, no real money)' else 'card payment refunded (provider test mode, no real money)' end, ip.invoice_id, true) returning id into v_entry;
      insert into public.journal_lines (entry_id, line_no, account_code, amount_cents, organization_id) values (v_entry, 1, '1200', v_post, null), (v_entry, 2, '1100', -v_post, ip.organization_id);
      perform app_private.audit(ip.organization_id, case when v_post > 0 then 'invoice.paid_test' else 'invoice.refunded_test' end, 'merchant_invoice', ip.invoice_id::text, null, jsonb_build_object('payment', ip.id, 'amount_cents', v_post));
    end if;
  elsif v_kind = 'payout_account' then
    v_what := 'payout_account';
    update public.courier_payout_accounts set ready = coalesce((p->>'ready')::boolean, false), updated_at = now() where account_ref = p->>'ref' returning courier_user_id into v_target;
    if not found then return '{"status": "ignored"}'; end if;
  elsif v_kind in ('payout_paid','payout_reversed') then
    v_what := 'payout';
    select * into po from public.payout_instructions where id = v_target for update;
    if not found then v_problem := 'no such payout';
    elsif po.status = 'APPROVED' then return '{"status": "retry"}';
    elsif po.provider_ref is distinct from p->>'ref' or po.amount_cents <> v_amount then v_problem := format('expected %s for transfer %s', po.amount_cents, po.provider_ref);
    elsif v_kind = 'payout_reversed' then v_problem := 'the provider took this payout back: the courier is still owed it';
    elsif po.status = 'SUBMITTED' then perform public.apply_payout_event(po.id, 'PAID', p->>'id', 'paid by the provider (test mode)');
    end if;
  elsif v_kind = 'screening' then
    v_what := 'screening';
    select * into s from public.screening_checks where provider = v_provider and provider_ref = p->>'ref' for update;
    if not found then return '{"status": "ignored"}'; end if;
    v_target := s.id;
    if s.status = 'REQUESTED' and p->>'result' in ('clear','consider') then
      update public.screening_checks set status = 'TEST_' || upper(p->>'result'), expires_on = current_date + 365, result_note = 'provider test mode: not a real background check', updated_at = now() where id = s.id;
    end if;
  else return '{"status": "ignored"}';
  end if;

  insert into public.provider_event_inbox (provider, provider_event_id, target_kind, target_id, event_type, to_state, amount_cents, status, reason, resolved_at)
  values (v_provider, p->>'id', v_what, v_target, coalesce(p->>'type', v_kind), v_kind, v_amount, case when v_problem is null then 'applied' else 'mismatch' end, v_problem, case when v_problem is null then now() end)
  on conflict (provider, provider_event_id) do nothing returning id into v_ev;
  if v_problem is not null then perform app_private.emit('provider.event_unresolved', app_private.platform_org_id(), v_target::text, jsonb_build_object('event', p->>'id', 'reason', v_problem)); end if;
  return jsonb_strip_nulls(jsonb_build_object('status', case when v_problem is null then 'applied' else 'mismatch' end, 'reason', v_problem));
end; $$;

-- ---------------------------------------------------------------- who may call what
do $$
declare f text;
begin
  foreach f in array array['app_private.switch_on(text)','app_private.e164(text)','app_private.contact_hash(text)','app_private.erase_recipient_contact()','app_private.drop_text_consent()','app_private.auto_dispatch_block(int)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['public.route_margins()','public.my_offer_breakdowns()','public.set_switch(text,boolean,text)','public.set_alert_contact(text,text)','public.set_recipient_contact(uuid,text,boolean,boolean)',
    'public.queue_test_message()','public.set_dispatch_limits(jsonb,text)','public.control_status()','public.features_on()','public.begin_invoice_payment(uuid)'] loop
    execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['public.queue_recipient_updates(uuid,text,text)','public.queue_alert_messages()','public.claim_outbound(int)','public.finish_outbound(uuid,boolean,text,text,text,boolean)',
    'public.auto_dispatch_check(int)','public.replan_waiting_orders()','public.attach_invoice_session(uuid,text)','public.attach_screening(uuid,text)','public.save_payout_account(uuid,text)',
    'public.due_test_payouts(int)','public.record_test_payout(uuid,text,text,int)','public.receive_test_event(jsonb)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f); execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
grant execute on function app_private.switch_on(text) to service_role;
revoke all on function public.stop_recipient_updates(text) from public;
grant execute on function public.stop_recipient_updates(text) to anon, authenticated;
