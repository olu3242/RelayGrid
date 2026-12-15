-- B66 payout controls (found by B65 workflow verification of WF17).
-- 1. run_settlement_batch (B12) posted courier payouts straight to the ledger, bypassing the B23 payout-instruction
--    lifecycle: no screening hold, no finance approval, no provider events. A batch now creates payout instructions
--    (courier pay 2000 and tips 2300) linked to the batch; money only "moves" (simulated) through approve_payout and
--    provider events, exactly as for a manually created instruction. Automation never approves a payout.
-- 2. PAID -> RECONCILED had no entry point: reconcile_settlement_batch now reconciles the batch's PAID instructions when
--    the batch reconciles.
-- Function bodies are the B12/B23/B37/B64 definitions with only the changes described.

alter table public.payout_instructions add column payable_account text not null default '2000' check (payable_account in ('2000','2300'));

create or replace function app_private.payout_instruction(p_courier uuid, p_account text, p_amount int, p_batch uuid, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_owed bigint;
begin
  select id into v_id from public.payout_instructions where idempotency_key = p_key;
  if found then return v_id; end if;
  select coalesce(-sum(amount_cents), 0) into v_owed from public.journal_lines where account_code = p_account and courier_user_id = p_courier;
  v_owed := v_owed - coalesce((select sum(amount_cents) from public.payout_instructions where courier_user_id = p_courier and payable_account = p_account
                               and status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED')), 0);
  perform app_private.require(p_amount between 1 and v_owed, 'payout exceeds unpaid courier balance', '22023');
  insert into public.payout_instructions (courier_user_id, settlement_batch_id, amount_cents, provider, idempotency_key, payable_account)
  values (p_courier, p_batch, p_amount, 'simulated', p_key, p_account) returning id into v_id;
  insert into public.payout_state_events (payout_id, from_state, to_state, actor_id) values (v_id, null, 'PENDING', app_private.actor_id());
  if app_private.courier_screening_ok(p_courier) then
    perform app_private.payout_move(v_id, 'ELIGIBLE', 'screening valid');
  else
    perform app_private.payout_move(v_id, 'HELD', 'screening missing, withdrawn or expired');
  end if;
  return v_id;
end; $$;
revoke all on function app_private.payout_instruction(uuid, text, int, uuid, text) from public;

create or replace function public.create_payout_instruction(p_courier uuid, p_amount int, p_batch uuid, p_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.assert_finance_actor();
  return app_private.payout_instruction(p_courier, '2000', p_amount, p_batch, p_key);
end; $$;

create or replace function public.apply_payout_event(p_id uuid, p_to text, p_provider_event_id text, p_reason text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v public.payout_instructions;
begin
  perform app_private.require((select auth.uid()) is null, 'payout provider events are service-only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payouts disabled', '55000');
  perform app_private.require(p_to in ('SUBMITTED','PAID','FAILED','RECONCILED'), 'provider events cannot set this state', '22023');
  perform 1 from public.payout_instructions where id = p_id for update;      -- lock first (see apply_payment_transition)
  perform app_private.require(found, 'payout instruction not found', '22023');
  if exists (select 1 from public.payout_state_events where payout_id = p_id and provider_event_id = p_provider_event_id) then
    return (select status from public.payout_instructions where id = p_id);
  end if;
  perform app_private.payout_move(p_id, p_to, p_reason, p_provider_event_id);
  select * into v from public.payout_instructions where id = p_id;
  if p_to = 'PAID' then
    perform app_private.post_entry('payout_instruction:' || p_id, 'payout', null,
      case v.payable_account when '2300' then 'courier tips payout (simulated provider)' else 'courier payout (simulated provider)' end, jsonb_build_array(
      jsonb_build_object('account', v.payable_account, 'amount_cents', v.amount_cents, 'courier_user_id', v.courier_user_id),
      jsonb_build_object('account', '1000', 'amount_cents', -v.amount_cents)), null, v.settlement_batch_id);
  end if;
  return p_to;
end; $$;

create or replace function public.run_settlement_batch(p_start date, p_end date) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_batch uuid; v_c record; v_order uuid; v_orders int := 0; v_payout bigint := 0; v_n int := 0;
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
  -- B66: unpaid courier balances become payout instructions (screening hold + finance approval + provider events)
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
  update public.settlement_batches set totals = jsonb_build_object('orders', v_orders, 'payout_instructions', v_n, 'courier_payouts_cents', v_payout,
    'simulated', true, 'payouts_require_approval', true)
   where id = v_batch;
  return v_batch;
end; $$;

create or replace function public.reconcile_settlement_batch(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_unbalanced int; v_total bigint; v_payable bigint; v_unrecognized int; v_p uuid; v_rec int := 0;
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
