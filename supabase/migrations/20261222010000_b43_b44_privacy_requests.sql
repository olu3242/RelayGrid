-- B43/B44: data-subject requests (supports R24, the privacy and retention policy).
--  * Export (B43): any signed-in person downloads their own data at once; the request is recorded (counts only, not data).
--  * Erasure (B44): requested by the person, decided by a platform owner/admin in a privileged session. Personal data is
--    pseudonymized; records the business must keep (ledger, audit trail, custody chain, payouts, tax) are retained
--    without contact details. Refused while anything is open (orders, routes, disputes, payouts, holds, sole ownership).
--  * Third-party recipients entered by merchants are the merchant's records (the merchant is the controller); they are
--    not reachable from a user's request and are covered by the retention policy instead.
-- The hosted authentication account (GoTrue) is deleted in the auth provider; that step is recorded as pending here.

alter table public.profiles drop constraint profiles_account_status_check;
alter table public.profiles add constraint profiles_account_status_check check (account_status in ('active','suspended','erased'));

create table public.privacy_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('export','erasure')),
  user_id uuid not null,                                   -- no FK: the record outlives the auth account
  status text not null default 'received' check (status in ('received','completed','refused')),
  reason text check (reason is null or length(reason) <= 500),
  due_at timestamptz not null default now() + interval '45 days',   -- Texas TDPSA response window
  decided_by uuid, decided_at timestamptz,
  decision_note text check (decision_note is null or length(decision_note) between 10 and 1000),
  result jsonb not null default '{}',
  created_at timestamptz not null default now(),
  check ((status = 'received') = (decided_at is null))
);
create unique index privacy_requests_one_open_erasure on public.privacy_requests (user_id) where kind = 'erasure' and status = 'received';
create index privacy_requests_open_idx on public.privacy_requests (due_at) where status = 'received';
alter table public.privacy_requests enable row level security;
revoke all on public.privacy_requests from anon, authenticated;
grant select on public.privacy_requests to authenticated;
create policy privacy_requests_read on public.privacy_requests for select to authenticated
  using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));

create or replace function app_private.privacy_request_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or old.status <> 'received' then
    raise exception 'privacy_requests: decided requests are append-only' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger privacy_requests_guard before update or delete on public.privacy_requests
  for each row execute function app_private.privacy_request_guard();

------------------------------------------------------------------------------------------------------------------------
-- B43 export: everything held about the caller as a person (not other people's data, not internal scoring).
create or replace function public.my_data_export() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v jsonb;
begin
  perform app_private.require(v_uid is not null, 'sign in to export your data', '42501');
  v := jsonb_build_object(
    'generated_at', now(),
    'account', (select jsonb_build_object('email', u.email) from auth.users u where u.id = v_uid),
    'profile', (select jsonb_build_object('display_name', p.display_name, 'phone', p.phone, 'account_status', p.account_status,
                  'notification_prefs', p.notification_prefs, 'quiet_hours', p.quiet_hours, 'created_at', p.created_at) from public.profiles p where p.id = v_uid),
    'memberships', coalesce((select jsonb_agg(jsonb_build_object('organization', o.name, 'role', m.role, 'since', m.created_at) order by m.created_at)
                  from public.organization_memberships m join public.organizations o on o.id = m.organization_id where m.user_id = v_uid), '[]'),
    'orders_as_customer', coalesce((select jsonb_agg(jsonb_build_object('reference', d.merchant_reference, 'status', d.status, 'created_at', d.created_at,
                  'dropoff_address', d.dropoff_address, 'recipient_name', d.recipient_name, 'recipient_phone', d.recipient_phone,
                  'dropoff_instructions', d.dropoff_instructions) order by d.created_at) from public.delivery_orders d where d.customer_user_id = v_uid), '[]'),
    'orders_created_for_a_business', (select count(*) from public.delivery_orders d where d.requested_by = v_uid and d.customer_user_id is distinct from v_uid),
    'notification_consents', coalesce((select jsonb_agg(jsonb_build_object('channel', c.channel, 'granted', c.granted, 'source', c.source, 'at', c.recorded_at) order by c.id)
                  from public.notification_consents c where c.user_id = v_uid), '[]'),
    'sign_in_history', coalesce((select jsonb_agg(jsonb_build_object('event', e.event, 'provider', e.provider, 'at', e.occurred_at) order by e.id)
                  from public.identity_events e where e.user_id = v_uid), '[]'),
    'courier', (select jsonb_build_object('status', c.status, 'vehicle_type', c.vehicle_type, 'service_radius_miles', c.service_radius_miles,
                  'document_status', c.document_status, 'insurance_status', c.insurance_status, 'eligibility_expires_on', c.eligibility_expires_on)
                  from public.courier_profiles c where c.user_id = v_uid),
    'screening', coalesce((select jsonb_agg(jsonb_build_object('provider', s.provider, 'status', s.status, 'consent_text_version', s.consent_text_version,
                  'consented_at', s.consented_at, 'expires_on', s.expires_on) order by s.created_at) from public.screening_checks s where s.courier_user_id = v_uid), '[]'),
    'payouts', coalesce((select jsonb_agg(jsonb_build_object('amount_cents', p.amount_cents, 'status', p.status, 'created_at', p.created_at) order by p.created_at)
                  from public.payout_instructions p where p.courier_user_id = v_uid), '[]'),
    'privacy_requests', coalesce((select jsonb_agg(jsonb_build_object('kind', r.kind, 'status', r.status, 'created_at', r.created_at) order by r.created_at)
                  from public.privacy_requests r where r.user_id = v_uid), '[]'),
    'retained_not_exported', jsonb_build_array(
      'financial ledger lines (tax and accounting retention)', 'audit trail (security and legal obligations)',
      'delivery records entered by merchants about their recipients (the merchant is the controller)'));
  insert into public.privacy_requests (kind, user_id, status, decided_by, decided_at, decision_note, result)
  values ('export', v_uid, 'completed', v_uid, now(), 'self-service export delivered immediately',
          (select jsonb_object_agg(k, case when jsonb_typeof(val) = 'array' then to_jsonb(jsonb_array_length(val)) else to_jsonb(val is not null and val <> 'null'::jsonb) end)
             from jsonb_each(v - 'generated_at' - 'retained_not_exported') x(k, val)));
  perform app_private.audit(null, 'privacy.export', 'user', v_uid::text, null, null);
  return v;
end; $$;
revoke all on function public.my_data_export() from public, anon;
grant execute on function public.my_data_export() to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- B44 erasure.
create or replace function public.request_erasure(p_reason text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_id uuid;
begin
  perform app_private.require(v_uid is not null, 'sign in to request erasure', '42501');
  perform app_private.require(not exists (select 1 from public.privacy_requests where user_id = v_uid and kind = 'erasure' and status = 'received'),
    'an erasure request is already open', '23505');
  insert into public.privacy_requests (kind, user_id, reason) values ('erasure', v_uid, nullif(trim(coalesce(p_reason, '')), '')) returning id into v_id;
  perform app_private.audit(null, 'privacy.erasure_requested', 'privacy_request', v_id::text, null, null);
  perform app_private.emit('privacy.erasure_requested', app_private.platform_org_id(), v_id::text, '{}');
  return v_id;
end; $$;
revoke all on function public.request_erasure(text) from public, anon;
grant execute on function public.request_erasure(text) to authenticated;

-- What must be resolved before personal data can be erased (empty = may proceed).
create or replace function app_private.erasure_blockers(p_user uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select array_remove(array[
    case when exists (select 1 from public.delivery_orders d where d.customer_user_id = p_user
                       and d.status not in ('settled','closed','cancelled','returned')) then 'open orders as a customer' end,
    case when exists (select 1 from public.routes r where r.courier_user_id = p_user and r.status not in ('completed','cancelled')) then 'an active route assignment' end,
    case when exists (select 1 from public.payout_instructions p where p.courier_user_id = p_user and p.status not in ('PAID','RECONCILED')) then 'unpaid courier payouts' end,
    case when exists (select 1 from public.exceptions x join public.delivery_orders d on d.id = x.order_id
                       where d.customer_user_id = p_user and x.status not in ('resolved','closed')) then 'an open exception or dispute' end,
    case when exists (select 1 from public.evidence_objects e join public.delivery_orders d on d.id = e.order_id
                       where d.customer_user_id = p_user and e.legal_hold) then 'evidence under legal hold' end,
    case when exists (select 1 from public.organization_memberships m where m.user_id = p_user and m.role = 'owner'
                       and not exists (select 1 from public.organization_memberships o where o.organization_id = m.organization_id and o.role = 'owner' and o.user_id <> p_user))
         then 'sole owner of an organization (transfer ownership first)' end
  ], null)
$$;
revoke all on function app_private.erasure_blockers(uuid) from public;

create or replace function public.privacy_request_queue() returns table (id uuid, kind text, status text, user_email text, reason text,
  due_at timestamptz, created_at timestamptz, blockers text[])
language sql stable security definer set search_path = '' as $$
  select r.id, r.kind, r.status, u.email::text, r.reason, r.due_at, r.created_at,
         case when r.status = 'received' and r.kind = 'erasure' then app_private.erasure_blockers(r.user_id) else '{}'::text[] end
    from public.privacy_requests r left join auth.users u on u.id = r.user_id
   where app_private.is_platform_role(array['owner','admin']) and (r.status = 'received' or r.created_at > now() - interval '90 days')
   order by (r.status = 'received') desc, r.due_at
$$;
revoke all on function public.privacy_request_queue() from public, anon;
grant execute on function public.privacy_request_queue() to authenticated;

create or replace function public.decide_erasure(p_request uuid, p_approve boolean, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.privacy_requests; v_blockers text[]; v_email text; v_orders int := 0; v_leads int := 0; v_result jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 10, 'a decision note of at least 10 characters is required', '22023');
  select * into r from public.privacy_requests where id = p_request for update;
  perform app_private.require(found and r.kind = 'erasure' and r.status = 'received', 'open erasure request not found', 'P0002');
  perform app_private.require(r.user_id <> (select auth.uid()), 'you cannot decide your own erasure request', '42501');
  if not p_approve then
    update public.privacy_requests set status = 'refused', decided_by = (select auth.uid()), decided_at = now(), decision_note = trim(p_note),
           result = jsonb_build_object('refused', true) where id = p_request;
    perform app_private.audit(null, 'privacy.erasure_refused', 'privacy_request', p_request::text, null, jsonb_build_object('note', trim(p_note)));
    return jsonb_build_object('status', 'refused');
  end if;
  v_blockers := app_private.erasure_blockers(r.user_id);
  perform app_private.require(cardinality(v_blockers) = 0, 'erasure blocked: ' || array_to_string(v_blockers, '; '), '22023');
  select lower(email) into v_email from auth.users where id = r.user_id;

  update public.profiles set display_name = 'Erased user', phone = null, quiet_hours = null, suspended_reason = 'erased on request',
         notification_prefs = '{"email": false, "sms": false, "in_app": false}', account_status = 'erased' where id = r.user_id;
  update public.delivery_orders set recipient_name = 'Erased', recipient_phone = null, dropoff_instructions = null,
         dropoff_address = 'Erased (ZIP ' || coalesce(dropoff_postal_code, 'unknown') || ')',
         dropoff_lat = round(dropoff_lat, 2), dropoff_lng = round(dropoff_lng, 2)        -- ~1 km: keeps zone analytics, not the home
   where customer_user_id = r.user_id;
  get diagnostics v_orders = row_count;
  insert into public.notification_consents (user_id, channel, granted, source)
    select r.user_id, c, false, 'erasure request ' || p_request from unnest(array['email','sms','push']) c;
  if v_email is not null then
    update public.merchant_prospects set contact_name = null, contact_phone = null, message = null,
           contact_email = 'erased-' || left(id::text, 8) || '@erased.invalid'
     where lower(contact_email) = v_email;
    get diagnostics v_leads = row_count;
  end if;
  delete from public.organization_memberships where user_id = r.user_id;            -- sole ownership was a blocker
  v_result := jsonb_build_object('profile', 'pseudonymized', 'customer_orders_pseudonymized', v_orders, 'crm_leads_pseudonymized', v_leads,
    'memberships_removed', true, 'notification_consents', 'revoked',
    'retained', jsonb_build_array('ledger lines', 'audit trail', 'custody chain', 'payout records', 'identity history (security)'),
    'auth_account', 'pending deletion in the authentication provider');
  update public.privacy_requests set status = 'completed', decided_by = (select auth.uid()), decided_at = now(), decision_note = trim(p_note),
         result = v_result where id = p_request;
  perform app_private.audit(null, 'privacy.erasure_completed', 'privacy_request', p_request::text, null, v_result);
  return v_result;
end; $$;
revoke all on function public.decide_erasure(uuid, boolean, text) from public, anon;
grant execute on function public.decide_erasure(uuid, boolean, text) to authenticated;

-- An erased account stays erased: no status change can reactivate it, and its pseudonymized profile cannot be re-filled.
create or replace function app_private.erased_profile_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if old.account_status = 'erased' and (new.account_status <> 'erased' or new.display_name is distinct from old.display_name or new.phone is not null) then
    raise exception 'profile was erased on request and cannot be changed or reactivated' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger profiles_erased_guard before update on public.profiles for each row execute function app_private.erased_profile_guard();
