-- G10/G11: failed-attempt evidence, return custody and fair courier pay for returned orders.
-- * Failing an order at the door (arrived_dropoff -> failed) requires a failed_attempt_photo (hash + scoped path).
--   Failures en route (picked_up / in_transit, e.g. vehicle breakdown) are not at the door and need no photo.
-- * Closing a return (return_required -> returned) requires a return_handoff custody event (package back with merchant).
-- * settle_returned_order accrues the courier's route pay for the attempt + return (same idempotency key as
--   settle_order, so a courier is never paid twice). No merchant revenue is posted: return billing is an open
--   commercial decision (D-020), so it is not invented here.

alter table public.custody_events drop constraint custody_events_kind_check;
alter table public.custody_events add constraint custody_events_kind_check check (kind in ('pickup_scan','pickup_photo','delivery_photo',
  'signature','pin_verified','recipient_confirmed','failed_attempt_photo','location_ping','package_condition','return_handoff'));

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
  end if;
end; $$;

create or replace function public.settle_returned_order(p_order uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_pay record;
begin
  perform app_private.assert_finance_actor();
  select * into v_o from public.delivery_orders where id = p_order for update;
  perform app_private.require(found and v_o.status = 'returned', 'only returned orders can be settled as returns', '22023');
  select * into v_pay from app_private.order_courier_pay(p_order);
  if v_pay.pay_cents > 0 then
    perform app_private.post_entry('courier:' || p_order, 'courier_accrual', p_order, 'courier pay: failed attempt + return', jsonb_build_array(
      jsonb_build_object('account', '5000', 'amount_cents', v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id),
      jsonb_build_object('account', '2000', 'amount_cents', -v_pay.pay_cents, 'courier_user_id', v_pay.courier_user_id)));
  end if;
  perform app_private.force_order_status(p_order, 'closed', 'system', 'return settled: courier paid; merchant return billing pending decision D-020');
end; $$;
revoke all on function public.settle_returned_order(uuid) from public, anon;
grant execute on function public.settle_returned_order(uuid) to authenticated, service_role;

-- A failed package is still in the courier's vehicle: the route stays in progress (and the courier keeps custody
-- rights) until the package is returned, re-planned or the order is otherwise closed.
create or replace function app_private.sync_route_progress() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.route_id is null or new.status = old.status then return null; end if;
  if new.status = 'arrived_pickup' then
    update public.routes set status = 'in_progress' where id = new.route_id and status = 'assigned';
  end if;
  if not exists (select 1 from public.delivery_orders o where o.route_id = new.route_id
                 and o.status not in ('delivered','settlement_pending','settled','closed','cancelled','returned'))
     and exists (select 1 from public.routes where id = new.route_id and status = 'in_progress') then
    update public.routes set status = 'completed' where id = new.route_id;
    -- Release the courier at completion time. A route finished before its planned start no longer leaves a
    -- reservation at that start (which blocked the courier from any other route beginning then).
    delete from public.capacity_reservations where route_id = new.route_id and lower(during) >= now();
    update public.capacity_reservations set during = tstzrange(lower(during), now())
     where route_id = new.route_id and lower(during) < now();
  end if;
  return null;
end; $$;
