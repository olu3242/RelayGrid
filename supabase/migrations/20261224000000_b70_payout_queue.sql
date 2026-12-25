-- B70: finance needs to see whose payout it is approving. profiles stay self-read only (RLS unchanged); this function
-- discloses exactly one extra field, the courier's display name, and only to a finance actor (owner, admin, finance).
create or replace function public.finance_payout_queue() returns table (
  id uuid, courier_user_id uuid, courier_name text, amount_cents int, status text, hold_reason text, created_at timestamptz, approved_at timestamptz)
language plpgsql stable security definer set search_path = '' as $fn$
begin
  perform app_private.require((select auth.uid()) is not null and app_private.is_platform_role(array['owner','admin','finance']), 'finance only');
  return query
    select p.id, p.courier_user_id, coalesce(nullif(trim(u.display_name), ''), 'courier ' || right(p.courier_user_id::text, 6)),
           p.amount_cents, p.status, p.hold_reason, p.created_at, p.approved_at
      from public.payout_instructions p left join public.profiles u on u.id = p.courier_user_id
     where p.status in ('PENDING','ELIGIBLE','HELD','APPROVED','SUBMITTED','FAILED')
     order by p.created_at, p.id;
end; $fn$;
revoke all on function public.finance_payout_queue() from public, anon;
grant execute on function public.finance_payout_queue() to authenticated;
