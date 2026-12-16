-- B69 seven-day rehearsal finding: a returned order closes through settle_returned_order, which pays the courier and leaves
-- merchant billing to the return assessment (D-020); it never recognizes delivery revenue, by design. The daily close and the
-- settlement-batch reconciliation counted those orders as "settled without revenue", so every close after any return was
-- marked unreconciled and opened a spurious FINN reconciliation case. One shared definition now excludes the return path
-- (and reports it separately), while a delivered order settled without revenue is still a difference.
create or replace function app_private.settled_without_revenue() returns int
language sql stable security definer set search_path = '' as $fn$
  select count(*)::int from public.delivery_orders o
   where o.status in ('settled','closed')
     and not exists (select 1 from public.journal_entries e where e.order_id = o.id and e.kind = 'revenue_recognition')
     and not exists (select 1 from public.order_events e where e.order_id = o.id and e.to_status = 'returned')
$fn$;
revoke all on function app_private.settled_without_revenue() from public, anon, authenticated;

create or replace function public.close_operating_day(p_day date default (now() at time zone 'America/Chicago')::date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_from timestamptz := (p_day::timestamp at time zone 'America/Chicago');
  v_to timestamptz := ((p_day + 1)::timestamp at time zone 'America/Chicago');
  m jsonb; v_ok boolean;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  perform app_private.require(not exists (select 1 from public.operating_day_closes where day = p_day), 'day already closed', '23505');
  m := jsonb_build_object(
    'day', p_day,
    'orders_created', (select count(*) from public.delivery_orders where created_at >= v_from and created_at < v_to),
    'delivered', (select count(distinct order_id) from public.order_events where to_status = 'delivered' and created_at >= v_from and created_at < v_to),
    'failed', (select count(distinct order_id) from public.order_events where to_status = 'failed' and created_at >= v_from and created_at < v_to),
    'returned', (select count(distinct order_id) from public.order_events where to_status = 'returned' and created_at >= v_from and created_at < v_to),
    'open_in_flight', (select count(*) from public.delivery_orders where status in ('planned','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff')),
    'open_exceptions', (select count(*) from public.exceptions where status in ('open','acknowledged')),
    'outbox_due', (select count(*) from app_private.outbox where status = 'pending' and next_attempt_at <= now()),
    'outbox_dead', (select count(*) from app_private.outbox where status = 'dead'),
    'trial_balance_cents', (select coalesce(sum(amount_cents), 0) from public.journal_lines),
    'unbalanced_entries', (select count(*) from (select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0) x),
    'settled_without_revenue', app_private.settled_without_revenue(),
    'returns_closed', (select count(*) from public.delivery_orders o where o.status = 'closed'
        and exists (select 1 from public.order_events e where e.order_id = o.id and e.to_status = 'returned')),
    'revenue_cents', (select coalesce(-sum(l.amount_cents), 0) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
        where l.account_code = '4000' and e.posted_at >= v_from and e.posted_at < v_to));
  v_ok := (m->>'trial_balance_cents')::bigint = 0 and (m->>'unbalanced_entries')::int = 0 and (m->>'settled_without_revenue')::int = 0;
  insert into public.operating_day_closes (day, closed_by, metrics, reconciled) values (p_day, (select auth.uid()), m, v_ok);
  perform app_private.audit(app_private.platform_org_id(), 'operations.day_closed', 'operating_day', p_day::text, null, m);
  perform app_private.emit('operations.day_closed', app_private.platform_org_id(), p_day::text, m);
  if not v_ok then
    perform app_private.emit('finance.reconciliation_difference', app_private.platform_org_id(), p_day::text, m || jsonb_build_object('source', 'daily_close'));
  end if;
  return m || jsonb_build_object('reconciled', v_ok);
end; $$;

create or replace function public.reconcile_settlement_batch(p_batch uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_unbalanced int; v_total bigint; v_payable bigint; v_unrecognized int; v_p uuid; v_rec int := 0;
begin
  perform app_private.assert_finance_actor();
  select count(*) into v_unbalanced from (select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0) x;
  select coalesce(sum(amount_cents), 0) into v_total from public.journal_lines;
  select coalesce(sum(amount_cents), 0) into v_payable from public.journal_lines where account_code in ('2000','2300');   -- <= 0: never overpaid
  v_unrecognized := app_private.settled_without_revenue();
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
