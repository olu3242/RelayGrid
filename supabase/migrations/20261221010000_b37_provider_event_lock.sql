-- B37: provider-event replay under concurrency. The replay check (same provider_event_id) ran before the row lock, so
-- simultaneous deliveries of one event could both pass it; the second then hit the state machine and returned an error
-- (HTTP 422) for an event that had been applied — money stayed correct (the state machine and the unique
-- (intent_id, provider_event_id) constraint refused a second capture) but a provider would treat the error as a failure and
-- keep retrying. Found by tests/integration/wave-e-concurrency. Fix: take the row lock before the replay check.

create or replace function public.apply_payment_transition(p_intent uuid, p_to text, p_amount int, p_provider_event_id text, p_detail jsonb default '{}')
returns text language plpgsql security definer set search_path = '' as $$
declare v public.payment_intents; v_amt int := coalesce(p_amount, 0);
begin
  perform app_private.require((select auth.uid()) is null, 'payment transitions come from verified provider events only');
  perform app_private.require(app_private.setting('payments_mode') = '"simulation"', 'live payments disabled', '55000');
  -- lock first: a concurrent duplicate of the same provider event waits here, then sees it recorded and returns the state
  select * into v from public.payment_intents where id = p_intent for update;
  perform app_private.require(found, 'payment intent not found', '22023');
  if exists (select 1 from public.payment_state_events where intent_id = p_intent and provider_event_id = p_provider_event_id) then
    return v.status;
  end if;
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
  update public.payment_intents set status = p_to, captured_cents = v.captured_cents, refunded_cents = v.refunded_cents,
         provider_ref = coalesce(provider_ref, p_detail->>'provider_ref'), updated_at = now() where id = p_intent;
  insert into public.payment_state_events (intent_id, from_state, to_state, amount_cents, provider_event_id, actor_id, detail)
  values (p_intent, v.status, p_to, p_amount, p_provider_event_id, app_private.actor_id(), coalesce(p_detail, '{}'));
  return p_to;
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
    perform app_private.post_entry('payout_instruction:' || p_id, 'payout', null, 'courier payout (simulated provider)', jsonb_build_array(
      jsonb_build_object('account', '2000', 'amount_cents', v.amount_cents, 'courier_user_id', v.courier_user_id),
      jsonb_build_object('account', '1000', 'amount_cents', -v.amount_cents)));
  end if;
  return p_to;
end; $$;
