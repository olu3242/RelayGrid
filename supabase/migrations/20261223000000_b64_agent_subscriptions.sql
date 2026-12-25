-- B64/B65: every governed agent receives a real business event (before B64 only CLARA and NEXUS did; ATLAS, PULSE, RELAY,
-- GUARDIAN, FINN and SAGE ran only when invoked by hand or by a test). This migration adds the missing events at their
-- authoritative source; the worker subscribes agents to them (src/server/worker.ts). Agents still only PROPOSE.
--   offer.rejected / offer.expired          -> RELAY      (DISPATCH_TIMEOUT)
--   capacity.shortage                       -> PULSE      (CAPACITY_SHORTAGE)   reported by dispatch when nobody is eligible
--   finance.reconciliation_difference       -> FINN       (RECONCILIATION_DIFFERENCE)
--   operations.day_closed                   -> SAGE       (DAILY_OPERATIONS_CLOSED)  from the new WF20 daily close
-- Function bodies below are the B09/B12 definitions unchanged except for the added emit.

create or replace function public.reject_offer(p_offer uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_off public.route_offers;
begin
  select * into v_off from public.route_offers where id = p_offer and courier_user_id = (select auth.uid());
  perform app_private.require(found, 'no open offer', '22023');
  perform 1 from public.routes where id = v_off.route_id for update;      -- same lock order as accept_offer
  select * into v_off from public.route_offers where id = p_offer for update;
  perform app_private.require(v_off.status = 'open', 'no open offer', '22023');
  update public.route_offers set status = 'rejected', responded_at = now(), reject_reason = left(trim(p_reason), 200) where id = p_offer;
  perform app_private.reopen_route_if_unoffered(v_off.route_id, 'offer rejected');
  -- B64: the rejection is an event; rejecting is never penalized (no courier score is touched here)
  perform app_private.emit('offer.rejected', null, v_off.route_id::text, jsonb_build_object('offer', p_offer));
end; $$;

create or replace function public.expire_offers() returns int
language plpgsql security definer set search_path = '' as $$
declare v_route uuid; v_n int;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  create temp table if not exists _expired_routes (route_id uuid) on commit drop;
  with x as (update public.route_offers set status = 'expired' where status = 'open' and expires_at <= now() returning route_id)
  insert into _expired_routes select route_id from x;
  select count(*) into v_n from _expired_routes;
  for v_route in select distinct route_id from _expired_routes loop
    perform app_private.emit('offer.expired', null, v_route::text, '{}');
  end loop;
  delete from _expired_routes;
  for v_route in select id from public.routes where status = 'offered' loop
    perform app_private.reopen_route_if_unoffered(v_route, 'offers expired');
  end loop;
  return v_n;
end; $$;

-- Dispatch found no eligible courier for a route (dispatch runs as service or as operations). One event per route per hour.
create or replace function public.report_capacity_shortage(p_route uuid, p_detail jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only');
  if exists (select 1 from app_private.outbox where topic = 'capacity.shortage' and aggregate_id = p_route::text and created_at > now() - interval '1 hour') then
    return false;
  end if;
  perform app_private.emit('capacity.shortage', null, p_route::text, coalesce(p_detail, '{}'));
  return true;
end; $$;
revoke all on function public.report_capacity_shortage(uuid, jsonb) from public, anon;
grant execute on function public.report_capacity_shortage(uuid, jsonb) to authenticated, service_role;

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
  if (select status from public.settlement_batches where id = p_batch) = 'failed' then          -- B64: FINN investigates
    perform app_private.emit('finance.reconciliation_difference', app_private.platform_org_id(), p_batch::text, v || jsonb_build_object('source', 'settlement_batch'));
  end if;
  return v || jsonb_build_object('status', (select status from public.settlement_batches where id = p_batch));
end; $$;

-- WF20 founder daily close: one append-only record per operating day (America/Chicago), from authoritative tables only.
create table public.operating_day_closes (
  day date primary key,
  closed_at timestamptz not null default now(),
  closed_by uuid,
  metrics jsonb not null,
  reconciled boolean not null
);
alter table public.operating_day_closes enable row level security;
revoke all on public.operating_day_closes from anon, authenticated;
grant select on public.operating_day_closes to authenticated;
create policy operating_day_closes_read on public.operating_day_closes for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create trigger operating_day_closes_append_only before update or delete on public.operating_day_closes
  for each row execute function app_private.append_only();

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
    'settled_without_revenue', (select count(*) from public.delivery_orders o where o.status in ('settled','closed')
        and not exists (select 1 from public.journal_entries e where e.order_id = o.id and e.kind = 'revenue_recognition')),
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
revoke all on function public.close_operating_day(date) from public, anon;
grant execute on function public.close_operating_day(date) to authenticated, service_role;

-- B64 subscription grants. An agent runs only for triggers listed on its definition (runtime denies anything else), so the
-- new business events are granted here, in a reviewed migration, never by the agents themselves. Existing triggers are kept.
update public.agent_definitions d set triggers = array(select distinct t from unnest(d.triggers || g.add) t order by t), updated_at = now()
  from (values ('PULSE', array['capacity.shortage']),
               ('RELAY', array['offer.rejected','offer.expired']),
               ('GUARDIAN', array['route.economics_rejected','route.economics_deferred']),
               ('FINN', array['finance.reconciliation_difference']),
               ('SAGE', array['operations.day_closed'])) g(code, add)
 where d.code = g.code;
select app_private.audit(null, 'agent.subscriptions_granted', 'agent', code, null,
                         jsonb_build_object('triggers', triggers, 'migration', '20261223000000_b64'))
  from public.agent_definitions where code in ('PULSE','RELAY','GUARDIAN','FINN','SAGE');
