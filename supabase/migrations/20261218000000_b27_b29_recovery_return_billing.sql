-- B27 / B29 / B24 (Wave A).
-- B27 (resolves L10): failed orders are recovered through recover_failed_order, which detaches the order from its
--   original route in one transaction, keeps route stops / custody / order events as history, accrues the courier's
--   attempt pay exactly once (idempotency key per order+route), lets the original route complete and releases the
--   courier's capacity. A plain failed -> planned transition is refused while the order is still attached.
-- B29 (D-020): responsibility-based return / redelivery billing with immutable pricing snapshots, versioned merchant
--   agreements, a hypothesis return-billing policy, hold-for-adjudication and finance-only posting. Courier pay is never
--   withheld by any billing outcome. Commercial validation stages for merchant discovery (no fabricated commitments).
-- B24: pre-dispatch economic revalidation of routes (approved / deferred / rejected) on live order revenue.

-- ===================================================================================================== B27
insert into app_private.order_transitions (from_status, to_status, scopes, reason_required)
values ('failed', 'in_transit', '{ops}', true) on conflict do nothing;      -- same-route retry (courier still holds it)

create table public.order_recoveries (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  organization_id uuid not null references public.organizations(id),
  from_route_id uuid references public.routes(id),
  action text not null check (action in ('retry_same_route','redeliver','reschedule','replacement_courier',
    'address_correction','alternate_destination','return')),
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 200),
  reason text not null check (length(reason) between 3 and 1000),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object'),
  attempt_courier_user_id uuid,
  attempt_pay_cents int not null default 0 check (attempt_pay_cents >= 0),
  attempt_entry_id uuid references public.journal_entries(id),
  created_by uuid,
  created_at timestamptz not null default now()
);
create index order_recoveries_order_idx on public.order_recoveries(order_id, created_at);
create trigger order_recoveries_append_only before update or delete on public.order_recoveries
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();
alter table public.order_recoveries enable row level security;
revoke all on public.order_recoveries from anon, authenticated;
grant select on public.order_recoveries to authenticated;
create policy order_recoveries_ops_read on public.order_recoveries for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy order_recoveries_merchant_read on public.order_recoveries for select to authenticated
  using (app_private.has_org_role(order_recoveries.organization_id, array['owner','admin','dispatcher']));

-- Route pay is split across every order that was ever on the route (route_stops are history), except orders cancelled
-- while still on it. An order detached for recovery keeps its share of the route it was attempted on, so the other
-- orders' shares never grow and the route never pays out more than courier_pay_cents.
create or replace function app_private.route_order_pay(p_route uuid, p_order uuid) returns table (courier_user_id uuid, pay_cents int)
language sql stable security definer set search_path = '' as $$
  with r as (select rt.id, rt.courier_user_id, rt.courier_pay_cents from public.routes rt where rt.id = p_route),
       members as (select o.id, o.created_at from public.delivery_orders o
                    where o.id in (select s.order_id from public.route_stops s where s.route_id = p_route)
                      and not (o.status = 'cancelled' and o.route_id is not distinct from p_route)),
       ords as (select m.id, row_number() over (order by m.created_at, m.id) rn, count(*) over () n from members m)
  select r.courier_user_id, (r.courier_pay_cents / ords.n + case when ords.rn <= r.courier_pay_cents % ords.n then 1 else 0 end)::int
  from r, ords where ords.id = p_order
$$;
revoke all on function app_private.route_order_pay(uuid, uuid) from public;

create or replace function app_private.order_courier_pay(p_order uuid) returns table (courier_user_id uuid, pay_cents int)
language sql stable security definer set search_path = '' as $$
  select * from app_private.route_order_pay((select route_id from public.delivery_orders where id = p_order), p_order)
$$;

-- Completion check shared by the order-status trigger and recovery (which removes an order from a route).
create or replace function app_private.maybe_complete_route(p_route uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_route is null then return false; end if;
  if exists (select 1 from public.delivery_orders o where o.route_id = p_route
             and o.status not in ('delivered','settlement_pending','settled','closed','cancelled','returned')) then
    return false;
  end if;
  update public.routes set status = 'completed' where id = p_route and status = 'in_progress';
  if not found then return false; end if;
  delete from public.capacity_reservations where route_id = p_route and lower(during) >= now();
  update public.capacity_reservations set during = tstzrange(lower(during), now()) where route_id = p_route and lower(during) < now();
  perform app_private.emit('route.completed', null, p_route::text, '{}'::jsonb);
  return true;
end; $$;
revoke all on function app_private.maybe_complete_route(uuid) from public;

create or replace function app_private.sync_route_progress() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.route_id is null or new.status = old.status then return null; end if;
  if new.status = 'arrived_pickup' then
    update public.routes set status = 'in_progress' where id = new.route_id and status = 'assigned';
  end if;
  perform app_private.maybe_complete_route(new.route_id);
  return null;
end; $$;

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
  elsif p_to = 'failed' and p_order.status = 'arrived_dropoff' then
    perform app_private.require(exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'failed_attempt_photo'),
      'failed attempt at the door requires a failed-attempt photo', '22023');
  elsif p_to = 'returned' then
    perform app_private.require(exists (select 1 from public.custody_events e where e.order_id = p_order.id and e.kind = 'return_handoff'),
      'return requires a return hand-off record', '22023');
  elsif p_to = 'planned' and p_order.status = 'failed' then
    -- L10: never leave a re-planned order attached to the route it failed on.
    perform app_private.require(p_order.route_id is null,
      'failed orders are re-planned with recover_failed_order (detaches the original route, preserves history and pay)', '22023');
  end if;
end; $$;

create or replace function public.recover_failed_order(p_order uuid, p_action text, p_reason text, p_detail jsonb, p_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_prev public.order_recoveries; v_id uuid; v_pay record; v_entry uuid; v_route uuid;
        d jsonb := coalesce(p_detail, '{}'); v_pay_cents int := 0; v_courier uuid;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  perform app_private.require(p_key is not null and length(p_key) between 8 and 200, 'recovery idempotency key required (8..200 chars)', '22023');
  select * into v_prev from public.order_recoveries where idempotency_key = p_key;
  if found then                                                       -- duplicate request: same result, nothing new posted
    perform app_private.require(v_prev.order_id = p_order and v_prev.action = p_action, 'idempotency key already used for a different recovery', '22023');
    return v_prev.id;
  end if;
  perform app_private.require(p_action in ('retry_same_route','redeliver','reschedule','replacement_courier','address_correction',
    'alternate_destination','return'), 'unsupported recovery action', '22023');
  perform app_private.require(length(coalesce(p_reason, '')) between 3 and 1000, 'recovery reason required', '22023');
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and v_o.status = 'failed', 'only failed orders can be recovered', '22023');
  v_route := v_o.route_id;

  if p_action = 'return' then
    perform app_private.force_order_status(p_order, 'return_required', 'ops', p_reason, jsonb_build_object('recovery', 'return'));
  elsif p_action = 'retry_same_route' then
    perform app_private.require(v_route is not null and exists (select 1 from public.routes where id = v_route and status = 'in_progress'),
      'same-route retry needs the original route still in progress', '22023');
    perform app_private.force_order_status(p_order, 'in_transit', 'ops', p_reason, jsonb_build_object('recovery', 'retry_same_route'));
  else
    if p_action = 'reschedule' then
      perform app_private.require(d ? 'window_start' and d ? 'window_end', 'reschedule needs window_start and window_end', '22023');
      perform app_private.require((d->>'window_start')::timestamptz > now() and (d->>'window_end')::timestamptz > (d->>'window_start')::timestamptz,
        'reschedule window must be in the future and end after it starts', '22023');
    elsif p_action in ('address_correction','alternate_destination') then
      perform app_private.require(d ?& array['dropoff_address','dropoff_postal_code','dropoff_lat','dropoff_lng'],
        'new destination needs dropoff_address, dropoff_postal_code, dropoff_lat, dropoff_lng', '22023');
      perform app_private.require(exists (select 1 from public.territory_service_areas a where a.territory_id = v_o.territory_id
        and a.postal_code = d->>'dropoff_postal_code'), 'new destination is outside the service area', '22023');
    end if;
    if v_route is not null then
      -- custody: the package must be back at its pickup point before another route can collect it
      perform app_private.require(exists (select 1 from public.custody_events e where e.order_id = p_order and e.kind = 'return_handoff'
        and e.route_id = v_route), 'package custody unresolved: record the return hand-off before re-planning', '22023');
      select * into v_pay from app_private.route_order_pay(v_route, p_order);
      v_pay_cents := coalesce(v_pay.pay_cents, 0); v_courier := v_pay.courier_user_id;
      if v_pay_cents > 0 then                                          -- courier is paid for the attempt; never twice
        v_entry := app_private.post_entry('courier:' || p_order || ':' || v_route, 'courier_accrual', p_order,
          'courier pay: failed attempt before re-planning', jsonb_build_array(
            jsonb_build_object('account', '5000', 'amount_cents', v_pay_cents, 'courier_user_id', v_courier),
            jsonb_build_object('account', '2000', 'amount_cents', -v_pay_cents, 'courier_user_id', v_courier)));
      end if;
    end if;
    update public.delivery_orders set route_id = null,
      window_start = case when p_action = 'reschedule' then (d->>'window_start')::timestamptz else window_start end,
      window_end = case when p_action = 'reschedule' then (d->>'window_end')::timestamptz else window_end end,
      dropoff_address = case when p_action in ('address_correction','alternate_destination') then d->>'dropoff_address' else dropoff_address end,
      dropoff_postal_code = case when p_action in ('address_correction','alternate_destination') then d->>'dropoff_postal_code' else dropoff_postal_code end,
      dropoff_lat = case when p_action in ('address_correction','alternate_destination') then (d->>'dropoff_lat')::numeric else dropoff_lat end,
      dropoff_lng = case when p_action in ('address_correction','alternate_destination') then (d->>'dropoff_lng')::numeric else dropoff_lng end,
      recipient_name = case when p_action = 'alternate_destination' and d ? 'recipient_name' then d->>'recipient_name' else recipient_name end
    where id = p_order;
    perform app_private.force_order_status(p_order, 'planned', 'ops', p_reason, jsonb_build_object('recovery', p_action, 'detached_from_route', v_route));
    perform app_private.force_order_status(p_order, 'ready_for_pickup', 'system', 'awaiting re-planning after recovery: ' || p_action);
    perform app_private.maybe_complete_route(v_route);
  end if;

  insert into public.order_recoveries (order_id, organization_id, from_route_id, action, idempotency_key, reason, detail,
    attempt_courier_user_id, attempt_pay_cents, attempt_entry_id, created_by)
  values (p_order, v_o.organization_id, v_route, p_action, p_key, p_reason, d, v_courier, v_pay_cents, v_entry, app_private.actor_id())
  returning id into v_id;
  update public.exceptions set recovery_log = recovery_log || jsonb_build_array(jsonb_build_object('at', now(), 'action', 'recovery:' || p_action,
      'succeeded', true, 'note', p_reason, 'actor', app_private.actor_id(), 'recovery_id', v_id))
   where order_id = p_order and status in ('open','acknowledged');
  perform app_private.audit(v_o.organization_id, 'order.recovery', 'delivery_order', p_order::text,
    jsonb_build_object('status', 'failed', 'route_id', v_route), jsonb_build_object('action', p_action, 'detail', d, 'recovery_id', v_id));
  perform app_private.emit('order.recovery', v_o.organization_id, p_order::text, jsonb_build_object('action', p_action, 'from_route', v_route));
  return v_id;
end; $$;
revoke all on function public.recover_failed_order(uuid, text, text, jsonb, text) from public, anon;
grant execute on function public.recover_failed_order(uuid, text, text, jsonb, text) to authenticated, service_role;

-- ===================================================================================================== B29
alter table public.pricing_policies drop constraint pricing_policies_kind_check;
alter table public.pricing_policies add constraint pricing_policies_kind_check
  check (kind in ('merchant_pricing','courier_compensation','allocation_hypothesis','return_billing'));
-- Hypothesis defaults for merchant-responsible returns/redeliveries when no merchant agreement says otherwise (simulation only).
insert into public.pricing_policies (kind, version, status, binding, params, notes, activated_at) values
('return_billing', 'return-billing-v1', 'active', false,
 '{"return_cents": 799, "redelivery_cents": 999, "recipient_unavailable_requires_contract": true}',
 'D-020 hypothesis: merchant-responsible return/redelivery defaults. Not commercially validated (BLK-006).', now());

alter table public.journal_entries drop constraint journal_entries_kind_check;
alter table public.journal_entries add constraint journal_entries_kind_check check (kind in ('revenue_recognition','courier_accrual',
  'payment_received','processing_fee','tip','credit','refund','adjustment','reversal','payout','dispute_hold','dispute_release',
  'insurance_allocation','return_charge'));

create or replace function app_private.validate_agreement_terms(p jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(p) = 'object'
     and not exists (select 1 from jsonb_each(p) e where e.key not in ('standard_cents','scheduled_cents','consolidated_cents','recurring_cents',
          'extra_stop_cents','waiting_free_minutes','waiting_cents_per_minute','return_cents','redelivery_cents',
          'recipient_unavailable_return_cents','recipient_unavailable_redelivery_cents','cancellation_cents',
          'minimum_monthly_orders','minimum_volume_shortfall_cents')
          or jsonb_typeof(e.value) <> 'number' or (e.value)::numeric < 0 or (e.value)::numeric <> trunc((e.value)::numeric)
          or (e.value)::numeric > 1000000)
$$;

create table public.merchant_agreements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  version int not null check (version >= 1),
  status text not null default 'active' check (status in ('active','superseded')),
  terms jsonb not null check (app_private.validate_agreement_terms(terms)),
  notes text check (length(notes) <= 2000),
  effective_from timestamptz not null default now(),
  superseded_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (organization_id, version)
);
create unique index merchant_agreements_one_active on public.merchant_agreements(organization_id) where status = 'active';
create or replace function app_private.merchant_agreement_immutable() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'merchant agreements are append-only' using errcode = '42501'; end if;
  if (new.terms, new.organization_id, new.version, new.effective_from, new.created_by) is distinct from
     (old.terms, old.organization_id, old.version, old.effective_from, old.created_by)
     or not (old.status = 'active' and new.status = 'superseded') then
    raise exception 'merchant agreement terms are immutable; create a new version' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger merchant_agreements_immutable before update or delete on public.merchant_agreements
  for each row execute function app_private.merchant_agreement_immutable();
alter table public.merchant_agreements enable row level security;
revoke all on public.merchant_agreements from anon, authenticated;
grant select on public.merchant_agreements to authenticated;
create policy merchant_agreements_staff_read on public.merchant_agreements for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance','dispatcher']));
create policy merchant_agreements_merchant_read on public.merchant_agreements for select to authenticated
  using (app_private.has_org_role(merchant_agreements.organization_id, array['owner','admin']));

create or replace function public.set_merchant_agreement(p_org uuid, p_terms jsonb, p_notes text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_version int;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']),
    'platform owner, admin or finance only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind = 'merchant'), 'merchant organization required', '22023');
  perform app_private.require(app_private.validate_agreement_terms(coalesce(p_terms, 'null')),
    'agreement terms must be known keys with non-negative integer values', '22023');
  select coalesce(max(version), 0) + 1 into v_version from public.merchant_agreements where organization_id = p_org;
  update public.merchant_agreements set status = 'superseded', superseded_at = now() where organization_id = p_org and status = 'active';
  insert into public.merchant_agreements (organization_id, version, terms, notes, created_by)
  values (p_org, v_version, p_terms, p_notes, app_private.actor_id()) returning id into v_id;
  perform app_private.audit(p_org, 'merchant_agreement.versioned', 'merchant_agreement', v_id::text, null,
    jsonb_build_object('version', v_version, 'terms', p_terms));
  return v_id;
end; $$;
revoke all on function public.set_merchant_agreement(uuid, jsonb, text) from public, anon;
grant execute on function public.set_merchant_agreement(uuid, jsonb, text) to authenticated, service_role;

create table public.return_assessments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  organization_id uuid not null references public.organizations(id),
  charge_kind text not null check (charge_kind in ('return','redelivery')),
  responsibility text not null check (responsibility in ('merchant_wrong_address','merchant_requested','recipient_unavailable',
    'courier_error','platform_failure','unclear')),
  scenario text not null check (scenario in ('A','B','C','D','E','F')),
  decision text not null check (decision in ('charge_merchant','no_charge','hold','platform_review')),
  amount_cents int not null default 0 check (amount_cents >= 0),
  pricing_snapshot jsonb not null check (jsonb_typeof(pricing_snapshot) = 'object'),
  basis text not null,
  status text not null default 'open' check (status in ('open','billed','closed','superseded')),
  supersedes_id uuid references public.return_assessments(id),
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 200),
  journal_entry_id uuid references public.journal_entries(id),
  note text check (length(note) <= 2000),
  assessed_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check ((decision = 'charge_merchant') = (amount_cents > 0)),
  check (status <> 'billed' or (decision = 'charge_merchant' and journal_entry_id is not null))
);
create unique index return_assessments_one_live on public.return_assessments(order_id, charge_kind) where status <> 'superseded';
create or replace function app_private.return_assessment_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'return assessments are append-only' using errcode = '42501'; end if;
  if (new.order_id, new.organization_id, new.charge_kind, new.responsibility, new.scenario, new.decision, new.amount_cents,
      new.pricing_snapshot, new.basis, new.supersedes_id, new.idempotency_key, new.assessed_by, new.created_at)
     is distinct from (old.order_id, old.organization_id, old.charge_kind, old.responsibility, old.scenario, old.decision, old.amount_cents,
      old.pricing_snapshot, old.basis, old.supersedes_id, old.idempotency_key, old.assessed_by, old.created_at)
     or old.status <> 'open' then
    raise exception 'return assessment decisions and pricing snapshots are immutable' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end; $$;
create trigger return_assessments_guard before update or delete on public.return_assessments
  for each row execute function app_private.return_assessment_guard();
alter table public.return_assessments enable row level security;
revoke all on public.return_assessments from anon, authenticated;
grant select on public.return_assessments to authenticated;
create policy return_assessments_staff_read on public.return_assessments for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance','dispatcher']));
create policy return_assessments_merchant_read on public.return_assessments for select to authenticated
  using (app_private.has_org_role(return_assessments.organization_id, array['owner','admin','dispatcher']));

-- Decision table (D-020). Amount and pricing source are frozen into the snapshot at assessment time.
create or replace function app_private.return_decision(p_org uuid, p_kind text, p_resp text)
returns table (scenario text, decision text, amount_cents int, snapshot jsonb, basis text)
language plpgsql stable security definer set search_path = '' as $$
declare a public.merchant_agreements; pol public.pricing_policies := public.active_policy('return_billing');
        v_key text := p_kind || '_cents'; v_ckey text := 'recipient_unavailable_' || p_kind || '_cents'; v_amt int;
        v_snap jsonb;
begin
  select * into a from public.merchant_agreements where organization_id = p_org and status = 'active';
  v_snap := jsonb_build_object('captured_at', now(), 'charge_kind', p_kind, 'responsibility', p_resp,
    'agreement_id', a.id, 'agreement_version', a.version, 'agreement_terms', a.terms,
    'policy_version', pol.version, 'policy_params', pol.params, 'policy_binding', pol.binding);
  if p_resp in ('merchant_wrong_address','merchant_requested') then
    v_amt := coalesce((a.terms->>v_key)::int, (pol.params->>v_key)::int);
    if coalesce(v_amt, 0) = 0 then
      return query select case when p_resp = 'merchant_wrong_address' then 'A' else 'B' end, 'hold', 0,
        v_snap || jsonb_build_object('source', 'none'), 'merchant responsible but no price configured; hold for finance';
      return;
    end if;
    return query select case when p_resp = 'merchant_wrong_address' then 'A' else 'B' end, 'charge_merchant', v_amt,
      v_snap || jsonb_build_object('source', case when a.terms ? v_key then 'merchant_agreement' else 'return_policy' end, 'amount_cents', v_amt),
      case when p_resp = 'merchant_wrong_address' then 'merchant supplied an incorrect address' else 'merchant requested the return' end;
  elsif p_resp = 'recipient_unavailable' then
    if a.id is not null and a.terms ? v_ckey and (a.terms->>v_ckey)::int > 0 then
      return query select 'C', 'charge_merchant', (a.terms->>v_ckey)::int,
        v_snap || jsonb_build_object('source', 'merchant_agreement', 'amount_cents', (a.terms->>v_ckey)::int),
        'recipient unavailable; charged per merchant agreement v' || a.version;
    else
      return query select 'C', 'hold', 0, v_snap || jsonb_build_object('source', 'none'),
        'recipient unavailable; no contractual terms; held for adjudication';
    end if;
  elsif p_resp = 'courier_error' then
    return query select 'D', 'platform_review', 0, v_snap || jsonb_build_object('source', 'none'),
      'courier error; platform review; merchant not charged; courier pay unaffected';
  elsif p_resp = 'platform_failure' then
    return query select 'E', 'no_charge', 0, v_snap || jsonb_build_object('source', 'none'), 'RelayGrid operational failure; no charge';
  else
    return query select 'F', 'hold', 0, v_snap || jsonb_build_object('source', 'none'), 'responsibility unclear; held for adjudication';
  end if;
end; $$;
revoke all on function app_private.return_decision(uuid, text, text) from public;

create or replace function app_private.insert_return_assessment(p_o public.delivery_orders, p_kind text, p_resp text, p_note text,
  p_key text, p_supersedes uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v record; v_id uuid;
begin
  select * into v from app_private.return_decision(p_o.organization_id, p_kind, p_resp);
  insert into public.return_assessments (order_id, organization_id, charge_kind, responsibility, scenario, decision, amount_cents,
    pricing_snapshot, basis, status, supersedes_id, idempotency_key, note, assessed_by)
  values (p_o.id, p_o.organization_id, p_kind, p_resp, v.scenario, v.decision, v.amount_cents, v.snapshot, v.basis,
    case when v.decision = 'no_charge' then 'closed' else 'open' end, p_supersedes, p_key, p_note, app_private.actor_id())
  returning id into v_id;
  perform app_private.audit(p_o.organization_id, 'return.assessed', 'return_assessment', v_id::text, null,
    jsonb_build_object('order', p_o.id, 'kind', p_kind, 'responsibility', p_resp, 'scenario', v.scenario, 'decision', v.decision,
      'amount_cents', v.amount_cents, 'supersedes', p_supersedes));
  perform app_private.emit('return.assessed', p_o.organization_id, v_id::text, jsonb_build_object('decision', v.decision, 'scenario', v.scenario));
  return v_id;
end; $$;
revoke all on function app_private.insert_return_assessment(public.delivery_orders, text, text, text, text, uuid) from public;

create or replace function public.assess_return(p_order uuid, p_kind text, p_responsibility text, p_note text, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_prev public.return_assessments;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']),
    'operations or finance only', '42501');
  perform app_private.require(p_key is not null and length(p_key) between 8 and 200, 'idempotency key required (8..200 chars)', '22023');
  select * into v_prev from public.return_assessments where idempotency_key = p_key;
  if found then
    perform app_private.require(v_prev.order_id = p_order and v_prev.charge_kind = p_kind, 'idempotency key already used for a different assessment', '22023');
    return v_prev.id;
  end if;
  perform app_private.require(p_kind in ('return','redelivery'), 'charge kind must be return or redelivery', '22023');
  perform app_private.require(p_responsibility in ('merchant_wrong_address','merchant_requested','recipient_unavailable','courier_error',
    'platform_failure','unclear'), 'unknown responsibility', '22023');
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found, 'order not found', '22023');
  perform app_private.require(exists (select 1 from public.order_events e where e.order_id = p_order and e.to_status = 'failed')
    or (p_kind = 'return' and exists (select 1 from public.order_events e where e.order_id = p_order and e.to_status = 'return_required')),
    'only orders with a failed attempt or a return can be assessed', '22023');
  perform app_private.require(not exists (select 1 from public.return_assessments r where r.order_id = p_order and r.charge_kind = p_kind
    and r.status <> 'superseded'), 'already assessed; adjudicate the existing assessment instead', '22023');
  return app_private.insert_return_assessment(v_o, p_kind, p_responsibility, p_note, p_key, null);
end; $$;
revoke all on function public.assess_return(uuid, text, text, text, text) from public, anon;
grant execute on function public.assess_return(uuid, text, text, text, text) to authenticated, service_role;

-- Held / platform-review assessments are re-decided by finance or platform staff; the old record is superseded, never edited.
create or replace function public.adjudicate_return(p_id uuid, p_responsibility text, p_note text, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v public.return_assessments; v_o public.delivery_orders; v_new uuid;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']),
    'platform owner, admin or finance only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(coalesce(p_note, '')) >= 10, 'adjudication requires a written rationale (10+ chars)', '22023');
  select id into v_new from public.return_assessments where idempotency_key = p_key;
  if found then return v_new; end if;
  select * into v from public.return_assessments where id = p_id for update;
  perform app_private.require(found and v.status = 'open' and v.decision in ('hold','platform_review'), 'only held or platform-review assessments can be adjudicated', '22023');
  perform app_private.require(p_responsibility in ('merchant_wrong_address','merchant_requested','recipient_unavailable','courier_error',
    'platform_failure','unclear'), 'unknown responsibility', '22023');
  update public.return_assessments set status = 'superseded' where id = p_id;
  select * into v_o from public.delivery_orders where id = v.order_id;
  return app_private.insert_return_assessment(v_o, v.charge_kind, p_responsibility, p_note, p_key, p_id);
end; $$;
revoke all on function public.adjudicate_return(uuid, text, text, text) from public, anon;
grant execute on function public.adjudicate_return(uuid, text, text, text) to authenticated, service_role;

create or replace function public.bill_return_assessment(p_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v public.return_assessments; v_entry uuid;
begin
  perform app_private.assert_finance_actor();
  select * into v from public.return_assessments where id = p_id for update;
  perform app_private.require(found, 'assessment not found', '22023');
  if v.status = 'billed' then return v.journal_entry_id; end if;            -- idempotent
  perform app_private.require(v.status = 'open' and v.decision = 'charge_merchant', 'only open merchant-charge assessments can be billed', '22023');
  v_entry := app_private.post_entry('return_charge:' || p_id, 'return_charge', v.order_id,
    'merchant ' || v.charge_kind || ' charge (scenario ' || v.scenario || ')', jsonb_build_array(
      jsonb_build_object('account', '1100', 'amount_cents', v.amount_cents, 'organization_id', v.organization_id),
      jsonb_build_object('account', '4000', 'amount_cents', -v.amount_cents, 'organization_id', v.organization_id)));
  update public.return_assessments set status = 'billed', journal_entry_id = v_entry where id = p_id;
  perform app_private.audit(v.organization_id, 'return.billed', 'return_assessment', p_id::text, null,
    jsonb_build_object('amount_cents', v.amount_cents, 'entry', v_entry));
  return v_entry;
end; $$;
revoke all on function public.bill_return_assessment(uuid) from public, anon;
grant execute on function public.bill_return_assessment(uuid) to authenticated, service_role;

create or replace function public.settle_returned_order(p_order uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pay record;
begin
  perform app_private.assert_finance_actor();
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and v_o.status = 'returned', 'only returned orders can be settled as returns', '22023');
  select * into v_pay from app_private.order_courier_pay(p_order);
  if v_pay.pay_cents > 0 then          -- courier pay is never withheld, whatever the merchant billing outcome
    perform app_private.post_entry('courier:' || p_order, 'courier_accrual', p_order, 'courier pay: failed attempt + return', jsonb_build_array(
      jsonb_build_object('account', '5000', 'amount_cents', v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id),
      jsonb_build_object('account', '2000', 'amount_cents', -v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id)));
  end if;
  perform app_private.force_order_status(p_order, 'closed', 'system', 'return settled: courier paid; merchant billing via return assessment (D-020)');
end; $$;

-- Commercial validation workspace (merchant discovery). Evidence-gated stages; commitments only by a signed-in human.
alter table public.merchant_prospects
  add column validation_stage text not null default 'PROSPECT' check (validation_stage in
    ('PROSPECT','INTERVIEWED','INTERESTED','PRICE_ACCEPTED','PILOT_COMMITTED','ACTIVE','DECLINED')),
  add column validation_evidence jsonb not null default '{}' check (jsonb_typeof(validation_evidence) = 'object');

create or replace function public.record_validation_step(p_prospect uuid, p_stage text, p_evidence jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.merchant_prospects; e jsonb := coalesce(p_evidence, '{}');
        v_order text[] := array['PROSPECT','INTERVIEWED','INTERESTED','PRICE_ACCEPTED','PILOT_COMMITTED','ACTIVE'];
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin']),
    'commercial validation is recorded by a signed-in platform owner or admin (never automated)', '42501');
  select * into v from public.merchant_prospects where id = p_prospect for update;
  perform app_private.require(found, 'prospect not found', '22023');
  perform app_private.require(v.validation_stage <> 'DECLINED', 'prospect declined; create a new prospect to re-open', '22023');
  if p_stage = 'DECLINED' then
    perform app_private.require(length(coalesce(e->>'reason', '')) >= 3, 'decline needs a reason', '22023');
  else
    perform app_private.require(array_position(v_order, p_stage) = array_position(v_order, v.validation_stage) + 1,
      format('stages advance one at a time (%s -> %s not allowed)', v.validation_stage, p_stage), '22023');
    perform app_private.require(case p_stage
      when 'INTERVIEWED' then e ? 'interviewed_on' and length(coalesce(e->>'notes', '')) >= 20
      when 'INTERESTED' then length(coalesce(e->>'stated_need', '')) >= 10
      when 'PRICE_ACCEPTED' then (e->>'price_cents')::int > 0 and length(coalesce(e->>'accepted_by', '')) >= 2 and e ? 'evidence_ref'
      when 'PILOT_COMMITTED' then length(coalesce(e->>'signed_ref', '')) >= 3 and length(coalesce(e->>'committed_by', '')) >= 2
      when 'ACTIVE' then v.converted_organization_id is not null
      else false end, 'evidence required for ' || p_stage || ' is missing', '22023');
  end if;
  update public.merchant_prospects set validation_stage = p_stage,
    validation_evidence = validation_evidence || jsonb_build_object(p_stage, e || jsonb_build_object('recorded_at', now(), 'recorded_by', (select auth.uid()))),
    last_touch_at = now()
   where id = p_prospect;
  perform app_private.audit(app_private.platform_org_id(), 'prospect.validation_step', 'merchant_prospect', p_prospect::text,
    jsonb_build_object('stage', v.validation_stage), jsonb_build_object('stage', p_stage));
end; $$;
revoke all on function public.record_validation_step(uuid, text, jsonb) from public, anon;
grant execute on function public.record_validation_step(uuid, text, jsonb) to authenticated;

create or replace function public.commercial_validation_summary() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform staff only', '42501');
  select jsonb_build_object(
    'interviews', count(*) filter (where validation_evidence ? 'INTERVIEWED'),
    'price_conversations', count(*) filter (where validation_evidence ? 'PRICE_ACCEPTED' or (validation_evidence->'INTERESTED') ? 'price_discussed'),
    'price_accepted', count(*) filter (where validation_evidence ? 'PRICE_ACCEPTED'),
    'pilot_commitments', count(*) filter (where validation_evidence ? 'PILOT_COMMITTED'),
    'active', count(*) filter (where validation_stage = 'ACTIVE'),
    'declined', count(*) filter (where validation_stage = 'DECLINED'),
    'targets', jsonb_build_object('interviews', 10, 'price_conversations', 3, 'pilot_commitments', 3, 'anchor_merchants_min', 9, 'anchor_merchants_max', 15))
  into r from public.merchant_prospects;
  return r;
end; $$;
revoke all on function public.commercial_validation_summary() from public, anon;
grant execute on function public.commercial_validation_summary() to authenticated, service_role;

-- ===================================================================================================== B24
alter table public.routes
  add column economic_status text not null default 'unchecked' check (economic_status in ('unchecked','approved','deferred','rejected')),
  add column economic_checked_at timestamptz,
  add column economic_detail jsonb;

-- Cancelling an order on an open route changes its revenue: keep revenue live and require re-validation.
create or replace function app_private.route_revenue_sync() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.route_id is null or new.status <> 'cancelled' or old.status = 'cancelled' then return null; end if;
  update public.routes set revenue_cents = (select coalesce(sum(o.quoted_price_cents), 0) from public.delivery_orders o
      where o.route_id = new.route_id and o.status <> 'cancelled'),
    economic_status = case when status in ('planned','offered') then 'unchecked' else economic_status end
   where id = new.route_id;
  return null;
end; $$;
create trigger delivery_orders_route_revenue after update of status on public.delivery_orders
  for each row execute function app_private.route_revenue_sync();

-- Pre-dispatch revalidation on live revenue. p_pay is the lowest floor-safe pay among eligible couriers (computed by the
-- dispatch service); null falls back to the planner's conservative target pay. Deferred = not viable now but there is
-- time to consolidate before the planned start; rejected = not viable and no time left.
create or replace function public.revalidate_route_economics(p_route uuid, p_pay int default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.routes; comp jsonb := (public.active_policy('courier_compensation')).params;
        v_rev int; v_n int; v_pay int; v_contrib int; v_min int; v_status text; v_detail jsonb; v_reasons text[] := '{}';
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  select * into r from public.routes where id = p_route for update;
  perform app_private.require(found and r.status in ('planned','offered'), 'only open routes are revalidated', '22023');
  select coalesce(sum(o.quoted_price_cents), 0), count(*) into v_rev, v_n
    from public.delivery_orders o where o.route_id = p_route and o.status <> 'cancelled';
  v_pay := greatest(coalesce(p_pay, r.target_courier_pay_cents), (comp->>'min_guaranteed_cents')::int);
  v_contrib := v_rev - v_pay - r.variable_costs_cents;
  v_min := greatest((comp->>'min_platform_contribution_cents')::int, (v_rev * (comp->>'min_platform_contribution_bps')::int / 10000));
  if v_n = 0 then v_reasons := array_append(v_reasons, 'no active orders on route'); end if;
  if v_contrib < v_min then v_reasons := array_append(v_reasons, format('contribution %s cents below minimum %s at pay %s', v_contrib, v_min, v_pay)); end if;
  v_status := case when cardinality(v_reasons) = 0 then 'approved'
                   when v_n > 0 and r.planned_start > now() + interval '30 minutes' then 'deferred' else 'rejected' end;
  v_detail := jsonb_build_object('status', v_status, 'reasons', to_jsonb(v_reasons), 'live_revenue_cents', v_rev,
    'planned_revenue_cents', r.revenue_cents, 'orders', v_n, 'pay_basis_cents', v_pay, 'pay_basis', case when p_pay is null then 'target' else 'best_candidate' end,
    'variable_costs_cents', r.variable_costs_cents, 'contribution_cents', v_contrib, 'min_contribution_cents', v_min,
    'policy_version', (public.active_policy('courier_compensation')).version, 'checked_at', now());
  update public.routes set revenue_cents = v_rev, economic_status = v_status, economic_checked_at = now(), economic_detail = v_detail where id = p_route;
  if v_status <> r.economic_status then
    perform app_private.emit('route.economics_' || v_status, null, p_route::text, v_detail);
  end if;
  return v_detail;
end; $$;
revoke all on function public.revalidate_route_economics(uuid, int) from public, anon;
grant execute on function public.revalidate_route_economics(uuid, int) to authenticated, service_role;

-- A route that failed revalidation cannot be offered until it is re-planned or revalidated as approved.
create or replace function app_private.route_offer_economic_gate() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  select economic_status into v_status from public.routes where id = new.route_id;
  perform app_private.require(v_status not in ('deferred','rejected'),
    format('route economics %s: consolidate, re-plan or revalidate before dispatch', v_status), '22023');
  return new;
end; $$;
create trigger route_offers_economic_gate before insert on public.route_offers
  for each row execute function app_private.route_offer_economic_gate();
