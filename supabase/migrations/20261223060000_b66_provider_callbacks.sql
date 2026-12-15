-- B66 provider callback certification (simulated provider only; live payments stay disabled).
--
-- * provider_event_inbox: every signature-verified callback is recorded once (provider, event id) with its outcome:
--   applied | duplicate | parked (arrived before its predecessor; replayed automatically when that arrives) |
--   rejected (unknown state or invalid amount) | mismatch (contradicts a later or final state). Nothing is dropped.
-- * Ledger: payment intents now post. Capture moves the merchant receivable to the PROCESSOR receivable (1200) — provider
--   acceptance is not settlement; only reconciliation against the provider moves 1200 to cash (1000). Refunds and
--   refund reversals move 1100 <-> 1200. A dispute posts nothing until its outcome (funds held by the provider).
-- * reconcile_payment_intent: compares the provider's view with ours; equal -> RECONCILED (+ settlement entry), different
--   -> mismatch recorded and evented, state unchanged.
-- * payment_reconciliation_queue: parked / rejected / mismatched events, stale PENDING / AUTHORIZED intents, open disputes
--   and payouts SUBMITTED for more than a day (pending payouts).
-- B37 lock-first replay protection is preserved: the inbox insert is the duplicate gate and the apply functions still
-- lock the target row before checking their own per-target event ledger.

alter table public.journal_entries drop constraint journal_entries_kind_check;
alter table public.journal_entries add constraint journal_entries_kind_check check (kind in ('revenue_recognition','courier_accrual',
  'payment_received','processing_fee','tip','credit','refund','adjustment','reversal','payout','dispute_hold','dispute_release',
  'insurance_allocation','return_charge','processor_settlement','refund_reversal'));

create table public.provider_event_inbox (
  id bigint generated always as identity primary key,
  provider text not null check (provider in ('simulated')),
  provider_event_id text not null check (length(provider_event_id) between 3 and 200),
  target_kind text not null check (target_kind in ('payment','payout')),
  target_id uuid not null,
  event_type text not null,
  to_state text not null,
  amount_cents int,
  status text not null check (status in ('applied','duplicate','parked','rejected','mismatch')),
  reason text,
  received_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (provider, provider_event_id)
);
create index provider_event_inbox_target_idx on public.provider_event_inbox(target_id, status, received_at);
alter table public.provider_event_inbox enable row level security;
revoke all on public.provider_event_inbox from anon, authenticated;
grant select on public.provider_event_inbox to authenticated;
create policy provider_event_inbox_finance_read on public.provider_event_inbox for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance']));

-- Ledger effect of a payment state change (idempotent per provider event).
create or replace function app_private.payment_ledger(v public.payment_intents, p_from text, p_to text, p_amount int, p_event text) returns void
language plpgsql security definer set search_path = '' as $$
declare k text := 'payment_intent:' || v.id || ':' || p_event;
begin
  if p_to = 'CAPTURED' and p_from = 'AUTHORIZED' then
    perform app_private.post_entry(k, 'payment_received', v.order_id, 'payment captured by provider (simulated): processor receivable, not settled', jsonb_build_array(
      jsonb_build_object('account', '1200', 'amount_cents', p_amount),
      jsonb_build_object('account', '1100', 'amount_cents', -p_amount, 'organization_id', v.organization_id)));
  elsif p_to in ('PARTIALLY_REFUNDED','REFUNDED') then
    perform app_private.post_entry(k, 'refund', v.order_id, 'payment refunded by provider (simulated)', jsonb_build_array(
      jsonb_build_object('account', '1100', 'amount_cents', p_amount, 'organization_id', v.organization_id),
      jsonb_build_object('account', '1200', 'amount_cents', -p_amount)));
  elsif p_to = 'REFUND_REVERSED' then
    perform app_private.post_entry(k, 'refund_reversal', v.order_id, 'refund reversed by provider (simulated)', jsonb_build_array(
      jsonb_build_object('account', '1200', 'amount_cents', p_amount),
      jsonb_build_object('account', '1100', 'amount_cents', -p_amount, 'organization_id', v.organization_id)));
  elsif p_to = 'RECONCILED' and v.captured_cents - v.refunded_cents > 0 then
    perform app_private.post_entry(k, 'processor_settlement', v.order_id, 'processor funds reconciled to cash (simulated)', jsonb_build_array(
      jsonb_build_object('account', '1000', 'amount_cents', v.captured_cents - v.refunded_cents),
      jsonb_build_object('account', '1200', 'amount_cents', -(v.captured_cents - v.refunded_cents))));
  end if;
end; $$;
revoke all on function app_private.payment_ledger(public.payment_intents, text, text, int, text) from public;

-- B37 body kept (lock first, per-intent replay gate); B66 adds refund reversal and ledger posting.
-- The body lives in app_private so finance-initiated reconciliation (checked by its own caller) can use it;
-- the public entry point stays service-only.
create or replace function app_private.payment_transition(p_intent uuid, p_to text, p_amount int, p_provider_event_id text, p_detail jsonb default '{}')
returns text language plpgsql security definer set search_path = '' as $$
declare v public.payment_intents; v_amt int := coalesce(p_amount, 0); v_to text := p_to; v_from text;
begin
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  select * into v from public.payment_intents where id = p_intent for update;
  perform app_private.require(found, 'payment intent not found', '22023');
  if exists (select 1 from public.payment_state_events where intent_id = p_intent and provider_event_id = p_provider_event_id) then
    return v.status;
  end if;
  v_from := v.status;
  if p_to = 'REFUND_REVERSED' then
    -- the provider could not complete a refund: the money stays captured
    perform app_private.require(v.status in ('PARTIALLY_REFUNDED','REFUNDED'), format('illegal payment transition %s -> REFUND_REVERSED', v.status), '22023');
    perform app_private.require(v_amt between 1 and v.refunded_cents, 'refund reversal exceeds refunded amount', '22023');
    v.refunded_cents := v.refunded_cents - v_amt;
    v_to := case when v.refunded_cents = 0 then 'CAPTURED' else 'PARTIALLY_REFUNDED' end;
  else
    perform app_private.require(exists (select 1 from app_private.payment_transitions where from_state = v.status and to_state = p_to),
      format('illegal payment transition %s -> %s', v.status, p_to), '22023');
    if p_to = 'CAPTURED' and v.status = 'AUTHORIZED' then
      perform app_private.require(v_amt between 1 and v.amount_cents, 'capture must be within the authorized amount', '22023');
      v.captured_cents := v_amt;
    elsif p_to in ('PARTIALLY_REFUNDED','REFUNDED') then
      perform app_private.require(v_amt >= 1 and v.refunded_cents + v_amt <= v.captured_cents, 'refund exceeds captured amount', '22023');
      v.refunded_cents := v.refunded_cents + v_amt;
      perform app_private.require((p_to = 'REFUNDED') = (v.refunded_cents = v.captured_cents), 'refund state does not match refunded amount', '22023');
    end if;
  end if;
  update public.payment_intents set status = v_to, captured_cents = v.captured_cents, refunded_cents = v.refunded_cents,
         provider_ref = coalesce(provider_ref, p_detail->>'provider_ref'), updated_at = now() where id = p_intent
   returning * into v;
  insert into public.payment_state_events (intent_id, from_state, to_state, amount_cents, provider_event_id, actor_id, detail)
  values (p_intent, v_from, v_to, p_amount, p_provider_event_id, app_private.actor_id(), coalesce(p_detail, '{}') || jsonb_build_object('event_to', p_to));
  perform app_private.payment_ledger(v, v_from, case when p_to = 'REFUND_REVERSED' then 'REFUND_REVERSED' else v_to end, v_amt, p_provider_event_id);
  return v_to;
end; $$;
revoke all on function app_private.payment_transition(uuid, text, int, text, jsonb) from public;

create or replace function public.apply_payment_transition(p_intent uuid, p_to text, p_amount int, p_provider_event_id text, p_detail jsonb default '{}')
returns text language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'payment transitions come from verified provider events only');
  return app_private.payment_transition(p_intent, p_to, p_amount, p_provider_event_id, p_detail);
end; $$;

-- Can `p_to` still be reached from `p_from` through legal transitions? (then an early event waits; else it contradicts)
create or replace function app_private.state_reachable(p_kind text, p_from text, p_to text) returns boolean
language sql stable security definer set search_path = '' as $$
  with recursive r(s, depth) as (
    select p_from, 0
    union
    select t.to_state, r.depth + 1 from r
      join (select from_state, to_state from app_private.payment_transitions where p_kind = 'payment'
            union all select from_state, to_state from app_private.payout_transitions where p_kind = 'payout') t on t.from_state = r.s
     where r.depth < 8)
  select exists (select 1 from r where s = p_to and depth > 0)
$$;
revoke all on function app_private.state_reachable(text, text, text) from public;

create or replace function app_private.inbox_apply(e public.provider_event_inbox) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if e.target_kind = 'payment' then
    return app_private.payment_transition(e.target_id, e.to_state, e.amount_cents, e.provider_event_id, jsonb_build_object('type', e.event_type));
  end if;
  return public.apply_payout_event(e.target_id, e.to_state, e.provider_event_id, e.event_type);
end; $$;
revoke all on function app_private.inbox_apply(public.provider_event_inbox) from public;

-- The webhook's entry point (service only).
create or replace function public.receive_provider_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e public.provider_event_inbox; v_state text; v_current text; v_kind text; v_target uuid; v_msg text; v_parked public.provider_event_inbox;
        v_progress boolean; v_replayed int := 0;
        v_known text[] := array['PENDING','AUTHORIZED','CAPTURED','FAILED','REFUNDED','PARTIALLY_REFUNDED','DISPUTED','RECONCILED','REFUND_REVERSED',
                                'SUBMITTED','PAID'];
begin
  perform app_private.require((select auth.uid()) is null, 'provider events are received by the service only', '42501');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  v_kind := case when p ? 'intent_id' then 'payment' when p ? 'payout_id' then 'payout' end;
  perform app_private.require(v_kind is not null, 'event references neither a payment intent nor a payout', '22023');
  v_target := coalesce(p->>'intent_id', p->>'payout_id')::uuid;
  insert into public.provider_event_inbox (provider, provider_event_id, target_kind, target_id, event_type, to_state, amount_cents, status)
  values ('simulated', p->>'id', v_kind, v_target, coalesce(p->>'type', 'unknown'), coalesce(p->>'to', ''), nullif(p->>'amount_cents', '')::int, 'applied')
  on conflict (provider, provider_event_id) do nothing returning * into e;
  if e.id is null then
    select * into e from public.provider_event_inbox where provider = 'simulated' and provider_event_id = p->>'id';
    return jsonb_build_object('status', 'duplicate', 'original_status', e.status, 'event', e.provider_event_id,
      'state', case e.target_kind when 'payment' then (select status from public.payment_intents where id = e.target_id)
                                  else (select status from public.payout_instructions where id = e.target_id) end);
  end if;
  v_current := case v_kind when 'payment' then (select status from public.payment_intents where id = v_target)
                           else (select status from public.payout_instructions where id = v_target) end;
  if v_current is null then
    update public.provider_event_inbox set status = 'rejected', reason = 'unknown ' || v_kind where id = e.id;
    return jsonb_build_object('status', 'rejected', 'reason', 'unknown ' || v_kind);
  end if;
  if not (e.to_state = any(v_known)) or (v_kind = 'payout' and e.to_state not in ('SUBMITTED','PAID','FAILED','RECONCILED')) then
    update public.provider_event_inbox set status = 'rejected', reason = format('unknown provider state %L', e.to_state) where id = e.id;
    perform app_private.emit('provider.event_unresolved', app_private.platform_org_id(), v_target::text, jsonb_build_object('event', e.provider_event_id, 'status', 'rejected'));
    return jsonb_build_object('status', 'rejected', 'reason', format('unknown provider state %s', e.to_state), 'state', v_current);
  end if;
  begin
    v_state := app_private.inbox_apply(e);
  exception when others then
    v_msg := sqlerrm;
    if v_msg like 'illegal % transition%' and e.to_state <> 'REFUND_REVERSED' and app_private.state_reachable(v_kind, v_current, e.to_state) then
      update public.provider_event_inbox set status = 'parked', reason = 'arrived before its predecessor: ' || v_msg where id = e.id;
      return jsonb_build_object('status', 'parked', 'reason', v_msg, 'state', v_current);
    end if;
    update public.provider_event_inbox set status = case when v_msg like 'illegal % transition%' then 'mismatch' else 'rejected' end,
           reason = v_msg where id = e.id;
    perform app_private.emit('provider.event_unresolved', app_private.platform_org_id(), v_target::text,
                             jsonb_build_object('event', e.provider_event_id, 'reason', v_msg));
    return jsonb_build_object('status', case when v_msg like 'illegal % transition%' then 'mismatch' else 'rejected' end, 'reason', v_msg, 'state', v_current);
  end;
  update public.provider_event_inbox set resolved_at = now() where id = e.id;
  -- replay parked events for the same target, oldest first, while any of them now applies
  loop
    v_progress := false;
    for v_parked in select * from public.provider_event_inbox where target_id = v_target and status = 'parked' order by received_at, id loop
      begin
        v_state := app_private.inbox_apply(v_parked);
        update public.provider_event_inbox set status = 'applied', resolved_at = now(), reason = 'replayed after its predecessor' where id = v_parked.id;
        v_progress := true; v_replayed := v_replayed + 1;
      exception when others then null;                          -- still waiting
      end;
    end loop;
    exit when not v_progress;
  end loop;
  return jsonb_build_object('status', 'applied', 'state', v_state, 'replayed', v_replayed);
end; $$;
revoke all on function public.receive_provider_event(jsonb) from public, anon, authenticated;
grant execute on function public.receive_provider_event(jsonb) to service_role;

-- Reconciliation against the provider's own view (finance or the service). Never forces our state to match.
create or replace function public.reconcile_payment_intent(p_intent uuid, p_provider jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.payment_intents; v_diff jsonb := '{}'; v_key text;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','finance']), 'finance only', '42501');
  select * into v from public.payment_intents where id = p_intent for update;
  perform app_private.require(found, 'payment intent not found', '22023');
  if p_provider->>'status' is distinct from v.status then v_diff := v_diff || jsonb_build_object('status', jsonb_build_array(v.status, p_provider->>'status')); end if;
  if (p_provider->>'captured_cents')::int is distinct from v.captured_cents then v_diff := v_diff || jsonb_build_object('captured_cents', jsonb_build_array(v.captured_cents, (p_provider->>'captured_cents')::int)); end if;
  if (p_provider->>'refunded_cents')::int is distinct from v.refunded_cents then v_diff := v_diff || jsonb_build_object('refunded_cents', jsonb_build_array(v.refunded_cents, (p_provider->>'refunded_cents')::int)); end if;
  v_key := 'reconcile:' || p_intent || ':' || md5(p_provider::text);
  if v_diff <> '{}' then
    insert into public.provider_event_inbox (provider, provider_event_id, target_kind, target_id, event_type, to_state, status, reason)
    values ('simulated', v_key, 'payment', p_intent, 'reconciliation', coalesce(p_provider->>'status', ''), 'mismatch', v_diff::text)
    on conflict (provider, provider_event_id) do nothing;
    perform app_private.emit('payment.reconciliation_mismatch', v.organization_id, p_intent::text, v_diff);
    perform app_private.audit(v.organization_id, 'payment.reconciliation_mismatch', 'payment_intent', p_intent::text, null, v_diff);
    return jsonb_build_object('reconciled', false, 'differences', v_diff, 'state', v.status);
  end if;
  perform app_private.require(v.status in ('CAPTURED','PARTIALLY_REFUNDED','REFUNDED'), format('nothing to settle in state %s', v.status), '22023');
  return jsonb_build_object('reconciled', true, 'state', app_private.payment_transition(p_intent, 'RECONCILED', null, v_key, '{"type":"reconciliation"}'));
end; $$;
revoke all on function public.reconcile_payment_intent(uuid, jsonb) from public, anon;
grant execute on function public.reconcile_payment_intent(uuid, jsonb) to authenticated, service_role;

create or replace view public.payment_reconciliation_queue with (security_invoker = true) as
  select 'provider_event'::text kind, i.target_kind, i.target_id, i.status detail, i.reason, i.received_at since
    from public.provider_event_inbox i where i.status in ('parked','rejected','mismatch') and i.resolved_at is null
  union all
  select 'stale_payment', 'payment', p.id, p.status, 'no provider confirmation for 24 hours', p.updated_at
    from public.payment_intents p where p.status in ('PENDING','AUTHORIZED') and p.updated_at < now() - interval '24 hours'
  union all
  select 'open_dispute', 'payment', p.id, p.status, 'funds held by the provider until the dispute outcome', p.updated_at
    from public.payment_intents p where p.status = 'DISPUTED'
  union all
  select 'pending_payout', 'payout', o.id, o.status, 'submitted for more than 24 hours without a paid or failed callback', o.updated_at
    from public.payout_instructions o where o.status = 'SUBMITTED' and o.updated_at < now() - interval '24 hours';
revoke all on public.payment_reconciliation_queue from anon, authenticated;
grant select on public.payment_reconciliation_queue to authenticated;

-- Finance resolves a queue item by hand (after checking the provider dashboard); the event row keeps its outcome.
create or replace function public.resolve_provider_event(p_id bigint, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.assert_finance_actor();
  perform app_private.require(length(coalesce(trim(p_note), '')) >= 5, 'a resolution note is required', '22023');
  update public.provider_event_inbox set resolved_at = now(), reason = coalesce(reason, '') || ' | resolved: ' || trim(p_note)
   where id = p_id and status in ('parked','rejected','mismatch') and resolved_at is null;
  perform app_private.require(found, 'no unresolved provider event with that id', '22023');
  perform app_private.audit(app_private.platform_org_id(), 'provider.event_resolved', 'provider_event', p_id::text, null, jsonb_build_object('note', trim(p_note)));
end; $$;
revoke all on function public.resolve_provider_event(bigint, text) from public, anon;
grant execute on function public.resolve_provider_event(bigint, text) to authenticated;
