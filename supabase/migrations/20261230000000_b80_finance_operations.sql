-- B80: financial operations (L17, L24, L29 engineering gaps). Simulation only: no live money moves (payments_mode).
-- 1. Merchant invoices: numbered, immutable documents built from receivable (1100) journal lines; each journal entry is
--    invoiced once; collections (payment_received) are applied against the invoice, not invoiced. Receivables aging view.
-- 2. Fleet payable: a fleet driver's pay is owed to the fleet, not the driver. At each settlement batch the driver's
--    courier payable (2000) is reclassified to fleet partner payable (2100, organization = fleet) by a balanced, idempotent
--    entry; the fleet then gets one payout instruction (held until the fleet organization is verified). Fleet statements.
-- 3. Provider pull reconciliation: provider transactions (pulled through the adapter) are compared with what we
--    recorded; missing, duplicate, delayed and mismatched events become findings and a finance intervention.
-- Courier compensation stays separate from merchant liability (D-020/D-023 unchanged).

------------------------------------------------------------------------------------------------------------------------
-- 1. Merchant invoices
create table public.merchant_invoices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  invoice_number text not null unique,
  period_start date not null, period_end date not null,
  currency text not null default 'USD' check (currency = 'USD'),
  charges_cents bigint not null check (charges_cents >= 0),
  credits_cents bigint not null check (credits_cents >= 0),
  total_cents bigint not null,
  due_on date not null,
  status text not null default 'issued' check (status in ('issued','void')),
  void_reason text,
  simulated boolean not null,
  policy_snapshot jsonb not null default '{}',
  issued_by uuid references auth.users(id),
  issued_at timestamptz not null default now(),
  unique (organization_id, period_start, period_end),
  check (period_start <= period_end),
  check (total_cents = charges_cents - credits_cents),
  check (status <> 'void' or length(void_reason) >= 5)
);
create index merchant_invoices_issued_by_idx on public.merchant_invoices (issued_by);
create table public.merchant_invoice_lines (
  invoice_id uuid not null references public.merchant_invoices(id),
  line_no int not null,
  journal_entry_id uuid not null unique references public.journal_entries(id),
  order_id uuid references public.delivery_orders(id),
  kind text not null,
  description text not null,
  amount_cents bigint not null check (amount_cents <> 0),
  pricing_version text,
  primary key (invoice_id, line_no)
);
create index merchant_invoice_lines_order_idx on public.merchant_invoice_lines (order_id);
alter table public.merchant_invoices enable row level security;
alter table public.merchant_invoice_lines enable row level security;
revoke all on public.merchant_invoices, public.merchant_invoice_lines from anon, authenticated;
grant select on public.merchant_invoices, public.merchant_invoice_lines to authenticated;
create policy merchant_invoices_read on public.merchant_invoices for select to authenticated
  using (app_private.has_org_role(organization_id, array['owner','admin','finance']) or app_private.is_platform_role(array['owner','admin','finance']));
create policy merchant_invoice_lines_read on public.merchant_invoice_lines for select to authenticated
  using (exists (select 1 from public.merchant_invoices i where i.id = invoice_id));
create trigger merchant_invoice_lines_immutable before update or delete on public.merchant_invoice_lines for each row execute function app_private.append_only();

create or replace function app_private.merchant_invoice_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'invoices are retained' using errcode = '42501'; end if;
  if (to_jsonb(new) - 'status' - 'void_reason') is distinct from (to_jsonb(old) - 'status' - 'void_reason')
     or not (old.status = 'issued' and new.status = 'void') then
    raise exception 'issued invoices are immutable (only issued -> void with a reason)' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger merchant_invoice_guard before update or delete on public.merchant_invoices for each row execute function app_private.merchant_invoice_guard();

create or replace function public.issue_merchant_invoice(p_org uuid, p_from date, p_to date, p_terms_days int default 15) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_no text; v_charges bigint; v_credits bigint; v_n int;
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind = 'merchant'), 'invoices are issued to merchant organizations', '22023');
  perform app_private.require(p_from <= p_to and p_to - p_from <= 92 and p_terms_days between 0 and 90, 'invoice period up to 92 days; terms 0-90 days', '22023');
  perform pg_advisory_xact_lock(hashtext('relaygrid:invoice:' || p_org));
  select id into v_id from public.merchant_invoices where organization_id = p_org and period_start = p_from and period_end = p_to;
  if found then return v_id; end if;                                                       -- idempotent per period
  create temp table if not exists _inv (entry uuid, order_id uuid, kind text, memo text, amount bigint, posted timestamptz, simulated boolean, pricing text) on commit drop;
  truncate _inv;
  insert into _inv
  select e.id, e.order_id, e.kind, e.memo, sum(l.amount_cents), e.posted_at, e.simulated,
         (select q.pricing_version from public.order_quotes q where q.order_id = e.order_id order by q.created_at desc limit 1)
    from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
   where l.account_code = '1100' and l.organization_id = p_org and e.kind <> 'payment_received'
     and (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to
     and not exists (select 1 from public.merchant_invoice_lines x where x.journal_entry_id = e.id)
   group by e.id having sum(l.amount_cents) <> 0;
  select count(*), coalesce(sum(greatest(amount, 0)), 0), coalesce(sum(greatest(-amount, 0)), 0) into v_n, v_charges, v_credits from _inv;
  perform app_private.require(v_n > 0, 'nothing to invoice in this period', '22023');
  v_no := format('INV-%s-%s-%s', to_char(p_to, 'YYYYMM'), upper(left(replace(p_org::text, '-', ''), 6)),
    lpad(((select count(*) from public.merchant_invoices where organization_id = p_org) + 1)::text, 4, '0'));
  insert into public.merchant_invoices (organization_id, invoice_number, period_start, period_end, charges_cents, credits_cents, total_cents, due_on,
    simulated, policy_snapshot, issued_by)
  values (p_org, v_no, p_from, p_to, v_charges, v_credits, v_charges - v_credits, p_to + p_terms_days,
    coalesce((select bool_or(simulated) from _inv), true),
    jsonb_build_object('pricing_versions', (select coalesce(jsonb_agg(distinct pricing) filter (where pricing is not null), '[]') from _inv),
                       'payments_mode', app_private.setting('payments_mode'), 'terms_days', p_terms_days, 'return_policy', 'D-020/D-023'),
    (select auth.uid()))
  returning id into v_id;
  insert into public.merchant_invoice_lines (invoice_id, line_no, journal_entry_id, order_id, kind, description, amount_cents, pricing_version)
  select v_id, row_number() over (order by posted, entry), entry, order_id, kind,
         coalesce(nullif(memo, ''), kind) || coalesce(' · ' || (select d.merchant_reference from public.delivery_orders d where d.id = _inv.order_id), ''), amount, pricing
    from _inv;
  perform app_private.audit(p_org, 'invoice.issued', 'merchant_invoice', v_id::text, null,
    jsonb_build_object('number', v_no, 'total_cents', v_charges - v_credits, 'lines', v_n));
  perform app_private.emit('invoice.issued', p_org, v_id::text, jsonb_build_object('number', v_no, 'total_cents', v_charges - v_credits, 'due_on', p_to + p_terms_days));
  return v_id;
end; $$;
revoke all on function public.issue_merchant_invoice(uuid, date, date, int) from public, anon;
grant execute on function public.issue_merchant_invoice(uuid, date, date, int) to authenticated, service_role;

create or replace function public.void_merchant_invoice(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.merchant_invoices;
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a void reason is required', '22023');
  select * into v from public.merchant_invoices where id = p_id for update;
  perform app_private.require(found and v.status = 'issued', 'only issued invoices can be voided', '22023');
  update public.merchant_invoices set status = 'void', void_reason = trim(p_reason) where id = p_id;
  perform app_private.audit(v.organization_id, 'invoice.voided', 'merchant_invoice', p_id::text, jsonb_build_object('status', 'issued'),
    jsonb_build_object('status', 'void', 'reason', trim(p_reason)));
end; $$;
revoke all on function public.void_merchant_invoice(uuid, text) from public, anon;
grant execute on function public.void_merchant_invoice(uuid, text) to authenticated;

-- Collected = receivable credits from payments on the invoice's orders. Voiding keeps the lines attached (immutable):
-- corrections go through the ledger (adjustment/reversal) and appear on the next period's invoice.
create or replace view public.merchant_receivables with (security_invoker = true) as
select i.id invoice_id, i.organization_id, i.invoice_number, i.period_start, i.period_end, i.total_cents, i.due_on, i.status, i.simulated,
  coalesce(c.collected, 0)::bigint collected_cents,
  (case when i.status = 'void' then 0 else greatest(i.total_cents - coalesce(c.collected, 0), 0) end)::bigint outstanding_cents,
  greatest((current_date - i.due_on), 0) days_past_due,
  case when i.status = 'void' then 'void'
       when i.total_cents - coalesce(c.collected, 0) <= 0 then 'paid'
       when current_date <= i.due_on then 'current'
       when current_date - i.due_on <= 30 then '1-30'
       when current_date - i.due_on <= 60 then '31-60'
       else '60+' end aging_bucket
from public.merchant_invoices i
left join lateral (
  select sum(-l.amount_cents) collected from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
   where l.account_code = '1100' and l.organization_id = i.organization_id and e.kind = 'payment_received' and l.amount_cents < 0
     and e.order_id in (select x.order_id from public.merchant_invoice_lines x where x.invoice_id = i.id)) c on true;
revoke all on public.merchant_receivables from public, anon, authenticated;
grant select on public.merchant_receivables to authenticated;

-- Finance needs merchant names to invoice, without opening the organizations table to the finance role.
create or replace function public.finance_merchant_directory() returns table (id uuid, name text, verification_status text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  return query select o.id, o.name, o.verification_status from public.organizations o where o.kind = 'merchant' order by o.name, o.id;
end; $$;
revoke all on function public.finance_merchant_directory() from public, anon;
grant execute on function public.finance_merchant_directory() to authenticated;

-- The invoice document: an explicit role check (merchant org owner/admin/finance or platform owner/admin/finance), and
-- 'not found' for everyone else, so the route never reveals whether an invoice exists.
create or replace function public.merchant_invoice_document(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid;
begin
  perform app_private.require((select auth.uid()) is not null, 'sign in required', '42501');
  select organization_id into v_org from public.merchant_invoices where id = p_id;
  perform app_private.require(v_org is not null and (app_private.has_org_role(v_org, array['owner','admin','finance'])
    or app_private.is_platform_role(array['owner','admin','finance'])), 'invoice not found', 'P0002');
  return (select jsonb_build_object(
    'invoice', jsonb_build_object('invoice_number', i.invoice_number, 'period_start', i.period_start, 'period_end', i.period_end, 'issued_at', i.issued_at,
      'due_on', i.due_on, 'status', i.status, 'void_reason', i.void_reason, 'simulated', i.simulated, 'charges_cents', i.charges_cents::text,
      'credits_cents', i.credits_cents::text, 'total_cents', i.total_cents::text, 'currency', i.currency, 'policy_snapshot', i.policy_snapshot, 'merchant', o.name,
      'collected_cents', r.collected_cents::text, 'outstanding_cents', r.outstanding_cents::text, 'aging_bucket', r.aging_bucket),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('line_no', l.line_no, 'kind', l.kind, 'description', l.description,
      'amount_cents', l.amount_cents::text, 'pricing_version', l.pricing_version) order by l.line_no), '[]') from public.merchant_invoice_lines l where l.invoice_id = i.id))
    from public.merchant_invoices i join public.organizations o on o.id = i.organization_id join public.merchant_receivables r on r.invoice_id = i.id
   where i.id = p_id);
end; $$;
revoke all on function public.merchant_invoice_document(uuid) from public, anon;
grant execute on function public.merchant_invoice_document(uuid) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- 2. Fleet payable and fleet payouts
alter table public.journal_entries drop constraint journal_entries_kind_check;
alter table public.journal_entries add constraint journal_entries_kind_check check (kind in ('revenue_recognition','courier_accrual',
  'payment_received','processing_fee','tip','credit','refund','adjustment','reversal','payout','dispute_hold','dispute_release',
  'insurance_allocation','return_charge','processor_settlement','refund_reversal','fleet_reclass')) not valid;
alter table public.journal_entries validate constraint journal_entries_kind_check;

alter table public.payout_instructions alter column courier_user_id drop not null,
  add column payee_organization_id uuid references public.organizations(id);
alter table public.payout_instructions add constraint payout_one_payee check ((courier_user_id is null) <> (payee_organization_id is null));
alter table public.payout_instructions drop constraint payout_instructions_payable_account_check,
  add constraint payout_instructions_payable_account_check check (payable_account in ('2000','2300','2100')),
  add constraint payout_fleet_account check ((payee_organization_id is not null) = (payable_account = '2100'));
create index payout_instructions_payee_org_idx on public.payout_instructions (payee_organization_id);

create or replace function app_private.fleet_payout_ok(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.organizations where id = p_org and kind = 'fleet' and verification_status = 'verified' and status = 'active');
$$;
revoke all on function app_private.fleet_payout_ok(uuid) from public;

-- Move each fleet driver's unpaid courier payable to the fleet (balanced, idempotent per batch and driver).
create or replace function app_private.fleet_reclass(p_batch uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare v record; v_n int := 0;
begin
  for v in
    select l.courier_user_id driver, cp.organization_id fleet, -sum(l.amount_cents)
             - coalesce((select sum(p.amount_cents) from public.payout_instructions p where p.courier_user_id = l.courier_user_id and p.payable_account = '2000'
                          and p.status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0) owed
      from public.journal_lines l
      join public.courier_profiles cp on cp.user_id = l.courier_user_id
      join public.organizations o on o.id = cp.organization_id and o.kind = 'fleet'
     where l.account_code = '2000' group by l.courier_user_id, cp.organization_id order by 1
  loop
    continue when v.owed <= 0;
    perform app_private.post_entry('fleet-reclass:' || p_batch || ':' || v.driver, 'fleet_reclass', null,
      'fleet driver pay owed to the fleet partner (B80)', jsonb_build_array(
        jsonb_build_object('account', '2000', 'amount_cents', v.owed, 'courier_user_id', v.driver),
        jsonb_build_object('account', '2100', 'amount_cents', -v.owed, 'organization_id', v.fleet, 'courier_user_id', v.driver)), null, p_batch);
    v_n := v_n + 1;
  end loop;
  return v_n;
end; $$;
revoke all on function app_private.fleet_reclass(uuid) from public;

create or replace function app_private.fleet_payout_instruction(p_org uuid, p_amount int, p_batch uuid, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_owed bigint;
begin
  select id into v_id from public.payout_instructions where idempotency_key = p_key;
  if found then return v_id; end if;
  select coalesce(-sum(amount_cents), 0) into v_owed from public.journal_lines where account_code = '2100' and organization_id = p_org;
  v_owed := v_owed - coalesce((select sum(amount_cents) from public.payout_instructions where payee_organization_id = p_org
                               and status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0);
  perform app_private.require(p_amount between 1 and v_owed, 'payout exceeds unpaid fleet balance', '22023');
  insert into public.payout_instructions (payee_organization_id, settlement_batch_id, amount_cents, provider, idempotency_key, payable_account)
  values (p_org, p_batch, p_amount, 'simulated', p_key, '2100') returning id into v_id;
  insert into public.payout_state_events (payout_id, from_state, to_state, actor_id) values (v_id, null, 'PENDING', app_private.actor_id());
  if app_private.fleet_payout_ok(p_org) then
    perform app_private.payout_move(v_id, 'ELIGIBLE', 'fleet organization verified');
  else
    perform app_private.payout_move(v_id, 'HELD', 'fleet organization not verified');
  end if;
  return v_id;
end; $$;
revoke all on function app_private.fleet_payout_instruction(uuid, int, uuid, text) from public;

create or replace function public.run_settlement_batch(p_start date, p_end date) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_batch uuid; v_c record; v_order uuid; v_orders int := 0; v_payout bigint := 0; v_n int := 0; v_fleet bigint := 0; v_fn int := 0; v_reclass int;
begin
  perform app_private.assert_finance_actor();
  select id into v_batch from public.settlement_batches where period_start = p_start and period_end = p_end;
  if found then return v_batch; end if;                                                      -- idempotent per period
  insert into public.settlement_batches (period_start, period_end, created_by) values (p_start, p_end, app_private.actor_id()) returning id into v_batch;
  for v_order in select o.id from public.delivery_orders o where o.status = 'settlement_pending'
                 and (o.updated_at at time zone 'America/Chicago')::date between p_start and p_end order by o.id for update loop
    perform app_private.force_order_status(v_order, 'settled', 'system', 'settlement batch', jsonb_build_object('batch', v_batch));
    v_orders := v_orders + 1;
  end loop;
  v_reclass := app_private.fleet_reclass(v_batch);                                           -- B80: fleet drivers are paid by their fleet
  for v_c in select l.courier_user_id, l.account_code, -sum(l.amount_cents)
                    - coalesce((select sum(p.amount_cents) from public.payout_instructions p where p.courier_user_id = l.courier_user_id
                                 and p.payable_account = l.account_code and p.status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0) owed
               from public.journal_lines l
              where l.account_code in ('2000','2300') and l.courier_user_id is not null group by 1, 2 order by 1, 2 loop
    continue when v_c.owed <= 0;
    perform app_private.payout_instruction(v_c.courier_user_id, v_c.account_code, v_c.owed::int, v_batch,
                                           'batch:' || v_batch || ':' || v_c.courier_user_id || ':' || v_c.account_code);
    v_payout := v_payout + v_c.owed; v_n := v_n + 1;
  end loop;
  for v_c in select l.organization_id fleet, -sum(l.amount_cents)
                    - coalesce((select sum(p.amount_cents) from public.payout_instructions p where p.payee_organization_id = l.organization_id
                                 and p.status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0) owed
               from public.journal_lines l where l.account_code = '2100' and l.organization_id is not null group by 1 order by 1 loop
    continue when v_c.owed <= 0;
    perform app_private.fleet_payout_instruction(v_c.fleet, v_c.owed::int, v_batch, 'batch:' || v_batch || ':fleet:' || v_c.fleet);
    v_fleet := v_fleet + v_c.owed; v_fn := v_fn + 1;
  end loop;
  update public.settlement_batches set totals = jsonb_build_object('orders', v_orders, 'payout_instructions', v_n, 'courier_payouts_cents', v_payout,
    'fleet_reclassified_drivers', v_reclass, 'fleet_payout_instructions', v_fn, 'fleet_payouts_cents', v_fleet,
    'simulated', true, 'payouts_require_approval', true)
   where id = v_batch;
  return v_batch;
end; $$;

create or replace function public.release_payout_hold(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  perform app_private.assert_finance_actor();
  select * into v from public.payout_instructions where id = p_id;
  if v.payee_organization_id is not null then
    perform app_private.require(app_private.fleet_payout_ok(v.payee_organization_id), 'fleet organization is not verified', '22023');
    perform app_private.payout_move(p_id, 'ELIGIBLE', 'hold released: fleet organization verified');
  else
    perform app_private.require(app_private.courier_screening_ok(v.courier_user_id), 'screening still not valid', '22023');
    perform app_private.payout_move(p_id, 'ELIGIBLE', 'hold released: screening valid');
  end if;
end; $$;

create or replace function public.apply_payout_event(p_id uuid, p_to text, p_provider_event_id text, p_reason text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  perform app_private.require((select auth.uid()) is null, 'payout provider events are service-only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payouts disabled', '55000');
  perform app_private.require(p_to in ('SUBMITTED','PAID','FAILED','RECONCILED'), 'provider events cannot set this state', '22023');
  perform 1 from public.payout_instructions where id = p_id for update;
  perform app_private.require(found, 'payout instruction not found', '22023');
  if exists (select 1 from public.payout_state_events where payout_id = p_id and provider_event_id = p_provider_event_id) then
    return (select status from public.payout_instructions where id = p_id);
  end if;
  perform app_private.payout_move(p_id, p_to, p_reason, p_provider_event_id);
  select * into v from public.payout_instructions where id = p_id;
  if p_to = 'PAID' then
    perform app_private.post_entry('payout_instruction:' || p_id, 'payout', null,
      case when v.payee_organization_id is not null then 'fleet partner payout (simulated provider)'
           when v.payable_account = '2300' then 'courier tips payout (simulated provider)' else 'courier payout (simulated provider)' end, jsonb_build_array(
      jsonb_build_object('account', v.payable_account, 'amount_cents', v.amount_cents, 'courier_user_id', v.courier_user_id, 'organization_id', v.payee_organization_id),
      jsonb_build_object('account', '1000', 'amount_cents', -v.amount_cents)), null, v.settlement_batch_id);
  end if;
  return p_to;
end; $$;

create or replace function public.finance_payout_queue()
returns table (id uuid, courier_user_id uuid, courier_name text, amount_cents integer, status text, hold_reason text, created_at timestamptz, approved_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','finance']), 'finance only');
  return query
    select p.id, p.courier_user_id,
           case when p.payee_organization_id is not null then 'fleet: ' || o.name
                else coalesce(nullif(trim(u.display_name), ''), 'courier ' || right(p.courier_user_id::text, 6)) end,
           p.amount_cents, p.status, p.hold_reason, p.created_at, p.approved_at
      from public.payout_instructions p left join public.profiles u on u.id = p.courier_user_id
      left join public.organizations o on o.id = p.payee_organization_id
     where p.status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED','FAILED')
     order by p.created_at, p.id;
end; $$;

-- batch reconciliation also proves no fleet partner was overpaid
create or replace function public.reconcile_settlement_batch(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_unbalanced int; v_total bigint; v_payable bigint; v_unrecognized int; v_p uuid; v_rec int := 0; v_fleet_over int;
begin
  perform app_private.assert_finance_actor();
  select count(*) into v_unbalanced from (select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0) x;
  select coalesce(sum(amount_cents), 0) into v_total from public.journal_lines;
  select coalesce(sum(amount_cents), 0) into v_payable from public.journal_lines where account_code in ('2000','2300');   -- <= 0: never overpaid
  select count(*) into v_fleet_over from (select organization_id from public.journal_lines where account_code = '2100'
    group by organization_id having sum(amount_cents) > 0) x;                                -- B80: no fleet partner overpaid
  v_unrecognized := app_private.settled_without_revenue();
  v := jsonb_build_object('unbalanced_entries', v_unbalanced, 'trial_balance_cents', v_total, 'courier_payable_cents', v_payable, 'fleet_partners_overpaid', v_fleet_over,
                          'settled_without_revenue', v_unrecognized);
  update public.settlement_batches set reconciliation = v,
    status = case when v_unbalanced = 0 and v_total = 0 and v_payable <= 0 and v_fleet_over = 0 and v_unrecognized = 0 then 'reconciled' else 'failed' end
  where id = p_batch;
  if (select status from public.settlement_batches where id = p_batch) = 'failed' then          -- B64: FINN investigates
    perform app_private.emit('finance.reconciliation_difference', app_private.platform_org_id(), p_batch::text, v || jsonb_build_object('source', 'settlement_batch'));
  else                                                                                         -- B66: paid instructions reconcile with their batch
    for v_p in select id from public.payout_instructions where settlement_batch_id = p_batch and status = 'PAID' order by id loop
      perform app_private.payout_move(v_p, 'RECONCILED', 'settlement batch reconciled');
      v_rec := v_rec + 1;
    end loop;
  end if;
  return (select reconciliation || jsonb_build_object('status', status, 'payouts_reconciled', v_rec) from public.settlement_batches where id = p_batch);
end; $$;


create or replace function public.fleet_statement(p_org uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_open bigint;
begin
  perform app_private.require(auth.uid() is not null, 'sign in required', '42501');
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin']) or app_private.is_platform_role(array['owner','admin','finance']),
    'fleet statements are available to fleet owners, admins and platform finance', '42501');
  perform app_private.require(exists (select 1 from public.organizations where id = p_org and kind = 'fleet'), 'not a fleet organization', '22023');
  perform app_private.require(p_from <= p_to and p_to - p_from <= 366, 'statement period must be 1 to 366 days', '22023');
  select coalesce(-sum(l.amount_cents), 0) into v_open from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
   where l.account_code = '2100' and l.organization_id = p_org and (e.posted_at at time zone 'America/Chicago')::date < p_from;
  return jsonb_build_object('organization_id', p_org, 'from', p_from, 'to', p_to, 'currency', 'USD', 'opening_owed_cents', v_open,
    'drivers', (select coalesce(jsonb_agg(jsonb_build_object('driver', d.driver, 'name', d.name, 'earned_cents', d.earned, 'routes', d.routes) order by d.name), '[]') from (
        select l.courier_user_id driver, coalesce(nullif(p.display_name, ''), 'driver ' || right(l.courier_user_id::text, 6)) name,
               -sum(l.amount_cents) earned, count(distinct e.id) routes
          from public.journal_lines l join public.journal_entries e on e.id = l.entry_id left join public.profiles p on p.id = l.courier_user_id
         where l.account_code = '2100' and l.organization_id = p_org and l.amount_cents < 0 and (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to
         group by 1, 2) d),
    'accrued_cents', coalesce((select -sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
         where l.account_code = '2100' and l.organization_id = p_org and l.amount_cents < 0 and (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to), 0),
    'paid_cents', coalesce((select sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
         where l.account_code = '2100' and l.organization_id = p_org and l.amount_cents > 0 and (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to), 0),
    'closing_owed_cents', coalesce((select -sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
         where l.account_code = '2100' and l.organization_id = p_org and (e.posted_at at time zone 'America/Chicago')::date <= p_to), 0),
    'payouts', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'amount_cents', amount_cents, 'status', status, 'hold_reason', hold_reason, 'created_at', created_at) order by created_at), '[]')
         from public.payout_instructions where payee_organization_id = p_org and (created_at at time zone 'America/Chicago')::date between p_from and p_to),
    'simulated', true);
end; $$;
revoke all on function public.fleet_statement(uuid, date, date) from public, anon;
grant execute on function public.fleet_statement(uuid, date, date) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- 3. Provider pull reconciliation
-- Webhooks are push; a provider can fail to send, send twice, send late or send a different amount. The worker pulls the
-- provider's own transaction list on a schedule and compares it with provider_event_inbox (what we actually received).
-- The simulated provider keeps its own record here, written when it issues an event (SimulatedProviderLedger), so a
-- test can issue an event and choose not to deliver it. A real provider's list comes from its API (BLK-003: none integrated).
create table app_private.simulated_provider_ledger (
  id text primary key check (length(id) between 3 and 200),
  type text not null,
  target_kind text not null check (target_kind in ('payment','payout')),
  target_id uuid not null,
  to_state text not null,
  amount_cents int,
  currency text not null default 'USD',
  created_at timestamptz not null default now()
);
create index simulated_provider_ledger_created_idx on app_private.simulated_provider_ledger (created_at);
revoke all on app_private.simulated_provider_ledger from public, anon, authenticated;

create or replace function public.sim_provider_record(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'the simulated provider ledger is service-only', '42501');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  perform app_private.require(coalesce(p->>'currency', 'USD') = 'USD', format('currency %s is not supported', p->>'currency'), '0A000');
  insert into app_private.simulated_provider_ledger (id, type, target_kind, target_id, to_state, amount_cents, currency, created_at)
  values (p->>'id', p->>'type', case when p ? 'payout_id' then 'payout' else 'payment' end, coalesce(p->>'intent_id', p->>'payout_id')::uuid,
          coalesce(p->>'to', ''), nullif(p->>'amount_cents', '')::int, coalesce(p->>'currency', 'USD'), coalesce((p->>'created_at')::timestamptz, now()))
  on conflict (id) do nothing;
end; $$;
revoke all on function public.sim_provider_record(jsonb) from public, anon, authenticated;
grant execute on function public.sim_provider_record(jsonb) to service_role;

create or replace function public.sim_provider_transactions(p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', id, 'type', type,
           case target_kind when 'payout' then 'payout_id' else 'intent_id' end, target_id, 'to', to_state, 'amount_cents', amount_cents,
           'currency', currency, 'created_at', created_at)) order by created_at, id), '[]')
    from app_private.simulated_provider_ledger where created_at >= p_from and created_at < p_to and (select auth.uid()) is null;
$$;
revoke all on function public.sim_provider_transactions(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.sim_provider_transactions(timestamptz, timestamptz) to service_role;

create table public.provider_reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  window_from timestamptz not null, window_to timestamptz not null,
  pulled int not null default 0, matched int not null default 0, in_flight int not null default 0, findings int not null default 0,
  delayed_after_minutes int not null,
  source text not null check (source in ('scheduled','manual')),
  run_key text,
  started_at timestamptz not null default now()
);
create table public.provider_reconciliation_findings (
  id bigint generated always as identity primary key,
  run_id uuid not null references public.provider_reconciliation_runs(id),
  kind text not null check (kind in ('missing','duplicate','delayed','mismatched')),
  provider_txn_id text not null,
  target_kind text, target_id uuid,
  expected jsonb, actual jsonb,
  status text not null default 'open' check (status in ('open','resolved')),
  resolved_by uuid references auth.users(id), resolution_note text, resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (kind, provider_txn_id)
);
create index provider_reconciliation_findings_run_idx on public.provider_reconciliation_findings (run_id);
create index provider_reconciliation_findings_resolver_idx on public.provider_reconciliation_findings (resolved_by);
alter table public.provider_reconciliation_runs enable row level security;
alter table public.provider_reconciliation_findings enable row level security;
revoke all on public.provider_reconciliation_runs, public.provider_reconciliation_findings from anon, authenticated;
grant select on public.provider_reconciliation_runs, public.provider_reconciliation_findings to authenticated;
create policy provider_recon_runs_read on public.provider_reconciliation_runs for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));
create policy provider_recon_findings_read on public.provider_reconciliation_findings for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));

-- p_txns: the provider's list, [{id, type, intent_id | payout_id, to, amount_cents?, currency?, created_at}]. Never changes
-- payment or payout state: findings are for finance to resolve through the governed RPCs.
create or replace function public.reconcile_provider_transactions(p_provider text, p_from timestamptz, p_to timestamptz, p_txns jsonb,
  p_source text default 'manual', p_run_key text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_run uuid; t jsonb; e public.provider_event_inbox; v_pulled int := 0; v_matched int := 0; v_flight int := 0; v_found int;
  v_delay int := coalesce((app_private.setting('provider_recon_delay_minutes'))::int, 60); v_at timestamptz; v_target uuid;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  perform app_private.require(p_provider = 'simulated', format('provider %s is not integrated (BLK-003)', p_provider), '0A000');
  perform app_private.require(p_source in ('scheduled','manual') and p_from < p_to and jsonb_typeof(coalesce(p_txns, '[]')) = 'array',
    'invalid reconciliation window or transaction list', '22023');
  perform pg_advisory_xact_lock(hashtext('relaygrid:provider_recon:' || p_provider));
  insert into public.provider_reconciliation_runs (provider, window_from, window_to, delayed_after_minutes, source, run_key)
  values (p_provider, p_from, p_to, v_delay, p_source, p_run_key) returning id into v_run;
  for t in select x from jsonb_array_elements(coalesce(p_txns, '[]')) x order by x->>'created_at', x->>'id' loop
    v_pulled := v_pulled + 1;
    perform app_private.require(coalesce(t->>'currency', 'USD') = 'USD', format('currency %s is not supported', t->>'currency'), '0A000');
    v_at := (t->>'created_at')::timestamptz;
    v_target := coalesce(t->>'intent_id', t->>'payout_id')::uuid;
    -- the provider reports the same operation twice under different ids (e.g. a double capture)
    if (t->>'type') in ('payment.captured','payout.paid') and exists (
         select 1 from jsonb_array_elements(p_txns) y where y->>'type' = t->>'type' and y->>'id' <> t->>'id'
            and coalesce(y->>'intent_id', y->>'payout_id') = coalesce(t->>'intent_id', t->>'payout_id')
            and (y->>'created_at', y->>'id') < (t->>'created_at', t->>'id')) then
      insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
      values (v_run, 'duplicate', t->>'id', case when t ? 'payout_id' then 'payout' else 'payment' end, v_target,
              jsonb_build_object('operations', 1), t) on conflict (kind, provider_txn_id) do nothing;
      continue;
    end if;
    select * into e from public.provider_event_inbox where provider = p_provider and provider_event_id = t->>'id';
    if not found then
      if v_at < now() - make_interval(mins => v_delay) then
        insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
        values (v_run, 'missing', t->>'id', case when t ? 'payout_id' then 'payout' else 'payment' end, v_target,
                t, jsonb_build_object('received', false)) on conflict (kind, provider_txn_id) do nothing;
      else
        v_flight := v_flight + 1;                                     -- within the delivery allowance: not yet a finding
      end if;
    elsif e.status in ('mismatch','rejected') or (t ? 'amount_cents' and (t->>'amount_cents')::int is distinct from e.amount_cents)
          or coalesce(t->>'to', e.to_state) <> e.to_state then
      insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
      values (v_run, 'mismatched', t->>'id', e.target_kind, e.target_id, jsonb_build_object('amount_cents', (t->>'amount_cents')::int, 'to', t->>'to'),
              jsonb_build_object('amount_cents', e.amount_cents, 'to', e.to_state, 'inbox_status', e.status, 'reason', e.reason))
      on conflict (kind, provider_txn_id) do nothing;
    elsif e.received_at > v_at + make_interval(mins => v_delay) then
      insert into public.provider_reconciliation_findings (run_id, kind, provider_txn_id, target_kind, target_id, expected, actual)
      values (v_run, 'delayed', t->>'id', e.target_kind, e.target_id, jsonb_build_object('within_minutes', v_delay, 'provider_at', v_at),
              jsonb_build_object('received_at', e.received_at, 'minutes_late', round(extract(epoch from (e.received_at - v_at)) / 60)))
      on conflict (kind, provider_txn_id) do nothing;
      v_matched := v_matched + 1;                                     -- applied, just late
    else
      v_matched := v_matched + 1;
    end if;
  end loop;
  select count(*) into v_found from public.provider_reconciliation_findings where run_id = v_run;
  update public.provider_reconciliation_runs set pulled = v_pulled, matched = v_matched, in_flight = v_flight, findings = v_found where id = v_run;
  if p_run_key is not null then
    insert into public.scheduled_job_runs (job, run_key, status, attempts, detail)
    values ('provider_reconciliation', p_run_key, 'succeeded', 1, jsonb_build_object('run', v_run, 'pulled', v_pulled, 'findings', v_found))
    on conflict (job, run_key) do update set status = 'succeeded', attempts = scheduled_job_runs.attempts + 1, last_error = null,
      next_attempt_at = null, detail = excluded.detail, updated_at = now();
  end if;
  if v_found > 0 then
    perform app_private.emit('finance.provider_recon_findings', app_private.platform_org_id(), v_run::text, jsonb_build_object('findings', v_found));
  end if;
  perform app_private.audit(app_private.platform_org_id(), 'finance.provider_reconciled', 'provider_reconciliation_run', v_run::text, null,
    jsonb_build_object('pulled', v_pulled, 'matched', v_matched, 'in_flight', v_flight, 'findings', v_found, 'source', p_source));
  return jsonb_build_object('run', v_run, 'pulled', v_pulled, 'matched', v_matched, 'in_flight', v_flight, 'findings', v_found);
end; $$;
revoke all on function public.reconcile_provider_transactions(text, timestamptz, timestamptz, jsonb, text, text) from public, anon;
grant execute on function public.reconcile_provider_transactions(text, timestamptz, timestamptz, jsonb, text, text) to authenticated, service_role;

-- Scheduler: once per America/Chicago day after local_time, over a lookback window; failures retry with backoff, then dead-letter.
create or replace function public.provider_recon_due(p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := coalesce(app_private.setting('provider_recon_schedule'), '{}'); tz text := coalesce(c->>'timezone', 'America/Chicago');
        v_local timestamp := p_now at time zone tz; v_key text := (p_now at time zone tz)::date::text; j public.scheduled_job_runs;
begin
  perform app_private.require((select auth.uid()) is null, 'the reconciliation scheduler runs as the service only', '42501');
  if not coalesce((c->>'enabled')::boolean, false) then return jsonb_build_object('due', false, 'reason', 'disabled'); end if;
  if v_local::time < coalesce(c->>'local_time', '06:00')::time then return jsonb_build_object('due', false, 'reason', 'before local time'); end if;
  select * into j from public.scheduled_job_runs where job = 'provider_reconciliation' and run_key = v_key;
  if found and (j.status in ('succeeded','dead') or j.next_attempt_at > p_now) then
    return jsonb_build_object('due', false, 'reason', j.status, 'run_key', v_key);
  end if;
  return jsonb_build_object('due', true, 'run_key', v_key, 'provider', 'simulated',
    'from', p_now - make_interval(hours => coalesce((c->>'lookback_hours')::int, 48)), 'to', p_now);
end; $$;
revoke all on function public.provider_recon_due(timestamptz) from public, anon, authenticated;
grant execute on function public.provider_recon_due(timestamptz) to service_role;

create or replace function public.provider_recon_failed(p_run_key text, p_error text, p_now timestamptz default now()) returns text
language plpgsql security definer set search_path = '' as $$
declare v_max int := coalesce((app_private.setting('provider_recon_schedule')->>'max_attempts')::int, 5); v_status text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  insert into public.scheduled_job_runs (job, run_key, status, attempts, last_error, next_attempt_at)
  values ('provider_reconciliation', p_run_key, case when v_max <= 1 then 'dead' else 'retrying' end, 1, left(p_error, 500), p_now + interval '2 minutes')
  on conflict (job, run_key) do update set attempts = scheduled_job_runs.attempts + 1, last_error = left(p_error, 500),
    status = case when scheduled_job_runs.attempts + 1 >= v_max then 'dead' else 'retrying' end,
    next_attempt_at = p_now + make_interval(mins => least(60, 2 ^ (scheduled_job_runs.attempts + 1))::int), updated_at = now()
  returning status into v_status;
  return v_status;
end; $$;
revoke all on function public.provider_recon_failed(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.provider_recon_failed(text, text, timestamptz) to service_role;

create or replace function public.resolve_provider_finding(p_id bigint, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 5, 'a resolution note is required', '22023');
  update public.provider_reconciliation_findings set status = 'resolved', resolved_by = auth.uid(), resolution_note = trim(p_note), resolved_at = now()
   where id = p_id and status = 'open';
  perform app_private.require(found, 'open finding not found', 'P0002');
  perform app_private.audit(app_private.platform_org_id(), 'finance.provider_finding_resolved', 'provider_reconciliation_finding', p_id::text, null,
    jsonb_build_object('note', trim(p_note)));
end; $$;
revoke all on function public.resolve_provider_finding(bigint, text) from public, anon;
grant execute on function public.resolve_provider_finding(bigint, text) to authenticated;

insert into app_private.settings (key, value) values
  ('provider_recon_delay_minutes', '60'),
  ('provider_recon_schedule', '{"enabled":true,"timezone":"America/Chicago","local_time":"06:00","lookback_hours":48,"max_attempts":5}')
on conflict (key) do nothing;

-- finance interventions: open provider findings and a dead-lettered reconciliation run
-- (also admits 'scheduler', which B77's dead-lettered day close needed: refresh_interventions would have failed on it)
alter table public.interventions drop constraint interventions_source_check,
  add constraint interventions_source_check check (source in ('worker','outbox','dead_letter','retry','provider','settlement','payout','exception','workflow',
    'sync_conflict','route_economics','routing','evidence','notification','inference','operating_cost','continuity','scheduler','provider_recon'));
alter function app_private.intervention_candidates() rename to intervention_candidates_b77;
create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b77()
  union all
  select 'provider_recon', 'provider_reconciliation_finding', f.id::text, case when f.kind = 'delayed' then 'medium' else 'high' end,
         format('Provider transaction %s: %s', f.provider_txn_id, f.kind),
         'Our records and the payment provider disagree: money may be unrecorded, double-counted or mis-stated', 'finance',
         'Compare the provider record with the ledger, correct it through the governed finance action, then resolve the finding with a note',
         'resolve_provider_finding', array['owner','admin','finance'], 240,
         jsonb_build_object('kind', f.kind, 'target_kind', f.target_kind, 'target_id', f.target_id, 'expected', f.expected, 'actual', f.actual)
    from public.provider_reconciliation_findings f where f.status = 'open'
  union all
  select 'scheduler', 'scheduled_job', j.job || ':' || j.run_key, 'high', format('Scheduled %s failed for %s', j.job, j.run_key),
         'Provider transactions were not compared with our records for that day', 'finance',
         'Read the error, fix the cause, then run the reconciliation from finance', 'manual:RUNBOOKS#provider-reconciliation',
         array['owner','admin','finance'], 240, jsonb_build_object('attempts', j.attempts, 'last_error', j.last_error)
    from public.scheduled_job_runs j where j.status = 'dead' and j.job = 'provider_reconciliation'
     and not exists (select 1 from public.provider_reconciliation_runs r where r.started_at > j.updated_at)   -- clears once a person runs it
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b77() from public;

------------------------------------------------------------------------------------------------------------------------
-- 4. Courier payable statement (the courier's own; route pay and tips are separate from any merchant billing, D-020/D-023)
create or replace function public.my_courier_statement(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_fleet uuid;
begin
  perform app_private.require(v_uid is not null, 'sign in required', '42501');
  perform app_private.require(p_from <= p_to and p_to - p_from <= 366, 'statement period must be 1 to 366 days', '22023');
  select cp.organization_id into v_fleet from public.courier_profiles cp join public.organizations o on o.id = cp.organization_id and o.kind = 'fleet'
   where cp.user_id = v_uid;
  return (with l as (
      select l.account_code, l.amount_cents, e.kind, (e.posted_at at time zone 'America/Chicago')::date d
        from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
       where l.courier_user_id = v_uid and l.account_code in ('2000','2300','2100'))
    select jsonb_build_object('from', p_from, 'to', p_to, 'currency', 'USD', 'simulated', true,
      'route_pay_cents', coalesce((select -sum(amount_cents) from l where account_code = '2000' and amount_cents < 0 and kind <> 'fleet_reclass' and d between p_from and p_to), 0),
      'tips_cents', coalesce((select -sum(amount_cents) from l where account_code = '2300' and amount_cents < 0 and d between p_from and p_to), 0),
      'paid_cents', coalesce((select sum(amount_cents) from l where account_code in ('2000','2300') and amount_cents > 0 and kind = 'payout' and d between p_from and p_to), 0),
      'owed_to_fleet_cents', coalesce((select sum(amount_cents) from l where account_code = '2000' and kind = 'fleet_reclass' and d between p_from and p_to), 0),
      'balance_owed_cents', coalesce((select -sum(amount_cents) from l where account_code in ('2000','2300') and d <= p_to), 0),
      'fleet_organization_id', v_fleet,
      'note', case when v_fleet is not null then 'Your route pay is paid to your fleet partner; tips are paid to you.' else null end,
      'payouts', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'account', payable_account, 'amount_cents', amount_cents, 'status', status,
          'hold_reason', hold_reason, 'created_at', created_at) order by created_at), '[]')
        from public.payout_instructions where courier_user_id = v_uid and (created_at at time zone 'America/Chicago')::date between p_from and p_to)));
end; $$;
revoke all on function public.my_courier_statement(date, date) from public, anon;
grant execute on function public.my_courier_statement(date, date) to authenticated;

------------------------------------------------------------------------------------------------------------------------
-- 5. WF16 invoice step: each invoiced order records the invoice on its WF16 instance (was NOT_IMPLEMENTED)
create or replace function app_private.wf_invoice_line() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.order_id is not null then
    perform app_private.wf_signal('invoice', 'issued', new.order_id::text, null, null, 'merchant_invoice_lines:' || new.invoice_id || ':' || new.line_no,
      jsonb_build_object('invoice_id', new.invoice_id));
  end if;
  return new;
end; $$;
create trigger merchant_invoice_lines_workflow after insert on public.merchant_invoice_lines for each row execute function app_private.wf_invoice_line();

select app_private.wf_redefine('WF16', null, array['settle_order','issue_merchant_invoice'], $j$[
  ["completed","Delivery completed","order","delivered","state","ASSISTED","S","courier"],
  ["eligible","Settlement-eligible (finance cadence starts)","event","delivery.settlement_eligible","event","AUTOMATED_LOCAL",null,"finance",null,null,"due at the next finance pass + grace (finance_settlement_cadence)"],
  ["contract","Applicable contract",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"agreement terms applied at quote"],
  ["charges","Revenue recognized and receivable posted","order","settlement_pending","state","ASSISTED","T","finance",null,"charged","finance action (settle_order); never automatic"],
  ["invoice","Invoice issued (numbered, immutable)","invoice","issued","human","ASSISTED","P","finance",null,null,"B80: issue_merchant_invoice per merchant and period; document at /app/invoices/<id>"],
  ["reconciliation","Reconciliation",null,null,"state","AUTOMATED_LOCAL",null,"finance",null,null,"settlement batch reconciliation (WF17), provider pull reconciliation (B80) and daily close (WF20)"]]$j$,
  'B80: WF16 invoice step implemented (merchant invoices)');

-- WF05 statement step: a fleet payout instruction (from a settlement batch) records on the fleet's onboarding workflow
create or replace function app_private.wf_fleet_payout() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.payee_organization_id is not null then
    perform app_private.wf_signal('fleet', 'payout_instruction', new.payee_organization_id::text, new.payee_organization_id, null,
      'payout_instructions:' || new.id, jsonb_build_object('payout_id', new.id, 'amount_cents', new.amount_cents));
  end if;
  return new;
end; $$;
create trigger payout_instructions_fleet_workflow after insert on public.payout_instructions for each row execute function app_private.wf_fleet_payout();

select app_private.wf_redefine('WF05', null, array['create_partner_organization','accept_invitation','create_invitation','upsert_my_courier_profile',
  'set_courier_status','set_my_availability','accept_offer','run_settlement_batch','fleet_statement'], $j$[
  ["organization","Fleet organization","organization","fleet_created","state","ASSISTED","S","hq"],
  ["administrator","Fleet administrator","fleet","administrator","state","ASSISTED",null,"fleet"],
  ["verification","Fleet verified","fleet","verification_verified","state","ASSISTED",null,"ops"],
  ["vehicles","Vehicles","fleet","vehicle","state","ASSISTED",null,"fleet",null,null,"fleet admin registers vehicles; assignment sets the driver's dispatch capacity"],
  ["drivers","Driver joined","fleet","driver","state","ASSISTED",null,"fleet"],
  ["eligibility","Driver activated","fleet","driver_active","state","ASSISTED",null,"ops"],
  ["capacity","Driver availability","fleet","availability","state","ASSISTED",null,"fleet"],
  ["assignment","First route assigned to a fleet driver","fleet","assignment","state","AUTOMATED_LOCAL","T","ops",null,"assigned"],
  ["statement","Fleet payable, payout instruction and statement","fleet","payout_instruction","state","AUTOMATED_LOCAL","P","finance",null,null,"B80: settlement reclassifies fleet drivers' pay to 2100 and instructs one payout to the fleet (held until verified); fleet_statement"]]$j$,
  'B80: WF05 fleet statement and payout implemented');
