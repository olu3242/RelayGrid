-- B12: double-entry ledger & settlement. Balanced (deferred check), immutable entries with reversals,
-- idempotent posting and provider callbacks, settlement gated on delivery and open disputes, simulation-only
-- money movement (payments_mode = simulation; no live capture or payout exists in this codebase).

create table public.ledger_accounts (
  code text primary key check (code ~ '^[0-9]{4}$'),
  name text not null, type text not null check (type in ('asset','liability','revenue','expense','equity'))
);
insert into public.ledger_accounts values
 ('1000','Cash clearing (simulated)','asset'), ('1100','Merchant receivables','asset'), ('1200','Processor receivable','asset'),
 ('2000','Courier payable','liability'), ('2100','Fleet partner payable','liability'), ('2200','Customer credits','liability'),
 ('2300','Tips payable','liability'), ('2400','Dispute reserve','liability'),
 ('4000','Delivery revenue','revenue'), ('4100','Refunds and credits (contra)','revenue'),
 ('5000','Courier compensation','expense'), ('5100','Payment processing fees','expense'), ('5200','Insurance allocation','expense');

create table public.journal_entries (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 200),
  kind text not null check (kind in ('revenue_recognition','courier_accrual','payment_received','processing_fee','tip','credit','refund',
    'adjustment','reversal','payout','dispute_hold','dispute_release','insurance_allocation')),
  order_id uuid references public.delivery_orders(id),
  settlement_batch_id uuid,
  memo text,
  reverses_entry_id uuid unique references public.journal_entries(id),
  simulated boolean not null default true,
  posted_by uuid, posted_at timestamptz not null default now()
);
create table public.journal_lines (
  entry_id uuid not null references public.journal_entries(id),
  line_no int not null check (line_no between 1 and 50),
  account_code text not null references public.ledger_accounts(code),
  amount_cents bigint not null check (amount_cents <> 0),     -- debit > 0, credit < 0
  organization_id uuid references public.organizations(id),
  courier_user_id uuid references auth.users(id),
  primary key (entry_id, line_no)
);
create index journal_entries_order_idx on public.journal_entries(order_id);
create index journal_lines_org_idx on public.journal_lines(organization_id) where organization_id is not null;
create index journal_lines_courier_idx on public.journal_lines(courier_user_id) where courier_user_id is not null;
create trigger journal_entries_append_only before update or delete on public.journal_entries for each row execute function app_private.append_only();
create trigger journal_lines_append_only before update or delete on public.journal_lines for each row execute function app_private.append_only();

create or replace function app_private.assert_entry_balanced() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_id uuid := (to_jsonb(new) ->> case when tg_table_name = 'journal_entries' then 'id' else 'entry_id' end)::uuid; v_sum bigint; v_n int;
begin
  select coalesce(sum(amount_cents), 0), count(*) into v_sum, v_n from public.journal_lines where entry_id = v_id;
  if v_n < 2 or v_sum <> 0 then
    raise exception 'journal entry % unbalanced (lines %, sum %)', v_id, v_n, v_sum using errcode = '23514';
  end if;
  return null;
end; $$;
create constraint trigger journal_entries_balanced after insert on public.journal_entries
  deferrable initially deferred for each row execute function app_private.assert_entry_balanced();
create constraint trigger journal_lines_balanced after insert on public.journal_lines
  deferrable initially deferred for each row execute function app_private.assert_entry_balanced();

alter table public.journal_entries enable row level security;
alter table public.journal_lines enable row level security;
alter table public.ledger_accounts enable row level security;
revoke all on public.journal_entries, public.journal_lines, public.ledger_accounts from anon, authenticated;
grant select on public.journal_entries, public.journal_lines, public.ledger_accounts to authenticated;
create policy ledger_accounts_read on public.ledger_accounts for select to authenticated using (true);
create policy journal_entries_finance_read on public.journal_entries for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance']));
create policy journal_lines_finance_read on public.journal_lines for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance']));
create policy journal_lines_merchant_read on public.journal_lines for select to authenticated     -- merchant statements
  using (journal_lines.organization_id is not null and app_private.has_org_role(journal_lines.organization_id, array['owner','admin','finance']));
create policy journal_lines_courier_read on public.journal_lines for select to authenticated      -- courier earnings
  using (journal_lines.courier_user_id = (select auth.uid()));
create policy journal_entries_party_read on public.journal_entries for select to authenticated
  using (exists (select 1 from public.journal_lines l where l.entry_id = journal_entries.id));

create or replace function app_private.assert_finance_actor() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']), 'finance only');
  perform app_private.assert_privileged_session();
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live money movement is disabled pending certification', '55000');
end; $$;
revoke all on function app_private.assert_finance_actor() from public;

-- Idempotent posting: same key returns the original entry and posts nothing.
create or replace function app_private.post_entry(p_key text, p_kind text, p_order uuid, p_memo text, p_lines jsonb,
  p_reverses uuid default null, p_batch uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_line jsonb; v_n int := 0;
begin
  select id into v_id from public.journal_entries where idempotency_key = p_key;
  if found then return v_id; end if;
  insert into public.journal_entries (idempotency_key, kind, order_id, memo, reverses_entry_id, settlement_batch_id, posted_by)
  values (p_key, p_kind, p_order, p_memo, p_reverses, p_batch, app_private.actor_id()) returning id into v_id;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_n := v_n + 1;
    insert into public.journal_lines (entry_id, line_no, account_code, amount_cents, organization_id, courier_user_id)
    values (v_id, v_n, v_line->>'account', (v_line->>'amount_cents')::bigint, (v_line->>'organization_id')::uuid, (v_line->>'courier_user_id')::uuid);
  end loop;
  set constraints public.journal_entries_balanced, public.journal_lines_balanced immediate;   -- fail fast inside this call
  set constraints public.journal_entries_balanced, public.journal_lines_balanced deferred;
  return v_id;
end; $$;
revoke all on function app_private.post_entry(text, text, uuid, text, jsonb, uuid, uuid) from public;

create or replace function public.post_adjustment(p_key text, p_memo text, p_lines jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(length(trim(coalesce(p_memo, ''))) >= 5, 'memo required', '22023');
  return app_private.post_entry(p_key, 'adjustment', null, p_memo, p_lines);
end; $$;

create or replace function public.reverse_entry(p_entry uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_e public.journal_entries;
begin
  perform app_private.assert_finance_actor();
  select * into v_e from public.journal_entries where id = p_entry;
  perform app_private.require(found, 'entry not found', 'P0002');
  perform app_private.require(v_e.kind <> 'reversal', 'reversals cannot be reversed; post a correcting entry', '22023');
  perform app_private.require(not exists (select 1 from public.journal_entries where reverses_entry_id = p_entry), 'entry already reversed', '23505');
  return app_private.post_entry('reversal:' || p_entry, 'reversal', v_e.order_id, p_reason,
    (select jsonb_agg(jsonb_build_object('account', account_code, 'amount_cents', -amount_cents, 'organization_id', organization_id,
                                         'courier_user_id', courier_user_id) order by line_no) from public.journal_lines where entry_id = p_entry),
    p_entry);
end; $$;

-- Courier pay per order: route pay split evenly; remainder cents to the earliest orders (deterministic).
create or replace function app_private.order_courier_pay(p_order uuid) returns table (courier_user_id uuid, pay_cents int)
language sql stable security definer set search_path = '' as $$
  with r as (select rt.courier_user_id, rt.courier_pay_cents, rt.id from public.routes rt join public.delivery_orders o on o.route_id = rt.id where o.id = p_order),
       ords as (select o.id, row_number() over (order by o.created_at, o.id) rn, count(*) over () n
                from public.delivery_orders o where o.route_id = (select id from r) and o.status not in ('cancelled'))
  select r.courier_user_id, (r.courier_pay_cents / ords.n + case when ords.rn <= r.courier_pay_cents % ords.n then 1 else 0 end)::int
  from r, ords where ords.id = p_order
$$;

-- Settlement eligibility: delivered, quoted price known, no open dispute/settlement exception.
create or replace function public.settle_order(p_order uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pay record;
begin
  perform app_private.assert_finance_actor();
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and v_o.status = 'delivered', 'only delivered orders can be settled', '22023');
  perform app_private.require(v_o.quoted_price_cents is not null, 'order has no accepted price', '22023');
  perform app_private.require(not exists (select 1 from public.exceptions where order_id = p_order and status in ('open','acknowledged')
    and kind in ('dispute','failed_proof','missing_package','damaged_package')), 'order has an open dispute or custody exception', '22023');
  select * into v_pay from app_private.order_courier_pay(p_order);
  perform app_private.post_entry('revenue:' || p_order, 'revenue_recognition', p_order, 'delivery revenue', jsonb_build_array(
    jsonb_build_object('account', '1100', 'amount_cents', v_o.quoted_price_cents, 'organization_id', v_o.organization_id),
    jsonb_build_object('account', '4000', 'amount_cents', -v_o.quoted_price_cents, 'organization_id', v_o.organization_id)));
  if v_pay.pay_cents > 0 then
    perform app_private.post_entry('courier:' || p_order, 'courier_accrual', p_order, 'courier guaranteed pay', jsonb_build_array(
      jsonb_build_object('account', '5000', 'amount_cents', v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id),
      jsonb_build_object('account', '2000', 'amount_cents', -v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id)));
  end if;
  perform app_private.force_order_status(p_order, 'settlement_pending', 'system', 'revenue recognized');
end; $$;

-- Tips go 100% to the courier and never count toward compensation floors.
create or replace function public.record_tip(p_order uuid, p_amount_cents int, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pay record;
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(p_amount_cents between 1 and 50000, 'invalid tip', '22023');
  select * into v_o from public.delivery_orders where id = p_order;
  select * into v_pay from app_private.order_courier_pay(p_order);
  perform app_private.require(v_pay.courier_user_id is not null, 'order has no courier', '22023');
  return app_private.post_entry('tip:' || p_key, 'tip', p_order, 'tip', jsonb_build_array(
    jsonb_build_object('account', '1100', 'amount_cents', p_amount_cents, 'organization_id', v_o.organization_id),
    jsonb_build_object('account', '2300', 'amount_cents', -p_amount_cents, 'courier_user_id', v_pay.courier_user_id)));
end; $$;

-- Provider callbacks: signature must be verified upstream; duplicates are no-ops.
create table public.payment_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('simulated')),
  provider_event_id text not null, event_type text not null, payload jsonb not null,
  signature_verified boolean not null,
  received_at timestamptz not null default now(), processed_at timestamptz, result jsonb,
  unique (provider, provider_event_id)
);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;
grant select on public.payment_events to authenticated;
create policy payment_events_finance_read on public.payment_events for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));

create or replace function public.ingest_payment_event(p_provider text, p_event_id text, p_type text, p_payload jsonb, p_signature_verified boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_ev public.payment_events; v_entry uuid; v_org uuid; v_amt int; v_fee int;
begin
  perform app_private.require((select auth.uid()) is null, 'provider callbacks are ingested by the service only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  insert into public.payment_events (provider, provider_event_id, event_type, payload, signature_verified)
  values (p_provider, p_event_id, p_type, p_payload, p_signature_verified)
  on conflict (provider, provider_event_id) do nothing returning * into v_ev;
  if v_ev.id is null then
    return jsonb_build_object('duplicate', true, 'result', (select result from public.payment_events where provider = p_provider and provider_event_id = p_event_id));
  end if;
  if not p_signature_verified then
    update public.payment_events set processed_at = now(), result = '{"status":"rejected","reason":"signature not verified"}' where id = v_ev.id;
    return jsonb_build_object('duplicate', false, 'result', '{"status":"rejected","reason":"signature not verified"}'::jsonb);
  end if;
  if p_type = 'charge.succeeded' then
    v_org := (p_payload->>'organization_id')::uuid; v_amt := (p_payload->>'amount_cents')::int; v_fee := coalesce((p_payload->>'fee_cents')::int, 0);
    v_entry := app_private.post_entry('payment:' || p_provider || ':' || p_event_id, 'payment_received', (p_payload->>'order_id')::uuid,
      'payment received (simulated)', jsonb_build_array(
        jsonb_build_object('account', '1000', 'amount_cents', v_amt - v_fee),
        jsonb_build_object('account', '5100', 'amount_cents', v_fee),
        jsonb_build_object('account', '1100', 'amount_cents', -v_amt, 'organization_id', v_org)) - case when v_fee = 0 then 1 else 99 end);
  end if;
  update public.payment_events set processed_at = now(), result = jsonb_build_object('status', 'processed', 'entry_id', v_entry) where id = v_ev.id;
  return jsonb_build_object('duplicate', false, 'result', jsonb_build_object('status', 'processed', 'entry_id', v_entry));
end; $$;
revoke all on function public.ingest_payment_event(text, text, text, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.ingest_payment_event(text, text, text, jsonb, boolean) to service_role;

-- Settlement batches: simulated courier payouts, orders -> settled, reconciliation invariants checked.
create table public.settlement_batches (
  id uuid primary key default gen_random_uuid(),
  period_start date not null, period_end date not null check (period_end >= period_start),
  status text not null default 'posted' check (status in ('posted','reconciled','failed')),
  totals jsonb not null default '{}', reconciliation jsonb,
  created_by uuid, created_at timestamptz not null default now(),
  unique (period_start, period_end)
);
alter table public.journal_entries add constraint journal_entries_batch_fk foreign key (settlement_batch_id) references public.settlement_batches(id);
alter table public.settlement_batches enable row level security;
revoke all on public.settlement_batches from anon, authenticated;
grant select on public.settlement_batches to authenticated;
create policy settlement_batches_finance_read on public.settlement_batches for select to authenticated using (app_private.is_platform_role(array['owner','admin','finance']));

create or replace function public.run_settlement_batch(p_start date, p_end date) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_batch uuid; v_c record; v_order uuid; v_orders int := 0; v_payout bigint := 0;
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
  for v_c in select l.courier_user_id, l.account_code, -sum(l.amount_cents) owed from public.journal_lines l
             where l.account_code in ('2000','2300') and l.courier_user_id is not null group by 1, 2 having -sum(l.amount_cents) > 0 loop
    perform app_private.post_entry('payout:' || v_batch || ':' || v_c.courier_user_id || ':' || v_c.account_code, 'payout', null,
      case v_c.account_code when '2300' then 'courier tips payout (simulated)' else 'courier payout (simulated)' end,
      jsonb_build_array(jsonb_build_object('account', v_c.account_code, 'amount_cents', v_c.owed, 'courier_user_id', v_c.courier_user_id),
                        jsonb_build_object('account', '1000', 'amount_cents', -v_c.owed)), null, v_batch);
    v_payout := v_payout + v_c.owed;
  end loop;
  update public.settlement_batches set totals = jsonb_build_object('orders', v_orders, 'courier_payouts_cents', v_payout, 'simulated', true)
   where id = v_batch;
  return v_batch;
end; $$;

create or replace function public.trial_balance() returns table (account_code text, account_name text, balance_cents bigint)
language sql stable security definer set search_path = '' as $$
  select a.code, a.name, coalesce(sum(l.amount_cents), 0)::bigint from public.ledger_accounts a left join public.journal_lines l on l.account_code = a.code
  where app_private.is_platform_role(array['owner','admin','finance']) or (select auth.uid()) is null
  group by a.code, a.name order by a.code
$$;

create or replace function public.reconcile_settlement_batch(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_unbalanced int; v_total bigint; v_payable bigint; v_unrecognized int;
begin
  perform app_private.assert_finance_actor();
  select count(*) into v_unbalanced from (select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0) x;
  select coalesce(sum(amount_cents), 0) into v_total from public.journal_lines;
  select coalesce(sum(amount_cents), 0) into v_payable from public.journal_lines where account_code in ('2000','2300');   -- <= 0: never overpaid
  select count(*) into v_unrecognized from public.delivery_orders o where o.status in ('settled','closed')
    and not exists (select 1 from public.journal_entries e where e.order_id = o.id and e.kind = 'revenue_recognition');
  v := jsonb_build_object('unbalanced_entries', v_unbalanced, 'trial_balance_cents', v_total, 'courier_payable_cents', v_payable,
                          'settled_without_revenue', v_unrecognized);
  update public.settlement_batches set reconciliation = v,
    status = case when v_unbalanced = 0 and v_total = 0 and v_payable <= 0 and v_unrecognized = 0 then 'reconciled' else 'failed' end
  where id = p_batch;
  return v || jsonb_build_object('status', (select status from public.settlement_batches where id = p_batch));
end; $$;

-- Disputes: hold recognized revenue in reserve; resolve by refund (credit merchant) or release.
create or replace function public.resolve_dispute(p_order uuid, p_outcome text, p_amount_cents int, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_rec boolean;
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(p_outcome in ('refund','release'), 'outcome must be refund or release', '22023');
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and v_o.status = 'disputed', 'order is not disputed', '22023');
  v_rec := exists (select 1 from public.journal_entries where order_id = p_order and kind = 'revenue_recognition');
  if p_outcome = 'refund' then
    perform app_private.require(p_amount_cents between 1 and v_o.quoted_price_cents, 'refund must be between 1 and the order price', '22023');
    if v_rec then
      perform app_private.post_entry('refund:' || p_order, 'refund', p_order, p_note, jsonb_build_array(
        jsonb_build_object('account', '4100', 'amount_cents', p_amount_cents, 'organization_id', v_o.organization_id),
        jsonb_build_object('account', '1100', 'amount_cents', -p_amount_cents, 'organization_id', v_o.organization_id)));
    end if;
  end if;
  perform app_private.force_order_status(p_order, 'closed', 'ops', p_outcome || ': ' || p_note);
  update public.exceptions set status = 'resolved', root_cause = coalesce(root_cause, 'policy'), resolution = p_outcome || ': ' || p_note, resolved_at = now()
   where order_id = p_order and kind = 'dispute' and status in ('open','acknowledged');
end; $$;

-- Accounting export (QuickBooks/Xero journal import shape).
create or replace function public.export_journal(p_from date, p_to date)
returns table (entry_date date, entry_id uuid, entry_kind text, account_code text, account_name text, debit_cents bigint, credit_cents bigint,
               memo text, reference text, simulated boolean)
language sql stable security definer set search_path = '' as $$
  select (e.posted_at at time zone 'America/Chicago')::date, e.id, e.kind, l.account_code, a.name,
         greatest(l.amount_cents, 0), greatest(-l.amount_cents, 0), e.memo, coalesce(e.order_id::text, e.idempotency_key), e.simulated
  from public.journal_entries e join public.journal_lines l on l.entry_id = e.id join public.ledger_accounts a on a.code = l.account_code
  where (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to
    and (app_private.is_platform_role(array['owner','admin','finance']) or (select auth.uid()) is null)
  order by e.posted_at, e.id, l.line_no
$$;

do $$
declare f text;
begin
  foreach f in array array['public.post_adjustment(text,text,jsonb)', 'public.reverse_entry(uuid,text)', 'public.settle_order(uuid)',
    'public.record_tip(uuid,int,text)', 'public.run_settlement_batch(date,date)', 'public.trial_balance()',
    'public.reconcile_settlement_batch(uuid)', 'public.resolve_dispute(uuid,text,int,text)', 'public.export_journal(date,date)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
