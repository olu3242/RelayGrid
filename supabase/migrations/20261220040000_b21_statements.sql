-- B21 gap closure: merchant statements (receivable account 1100, by organization) for merchant owners/admins/finance and
-- platform finance. Amounts are integer cents; every line says whether it was simulated money.
create or replace function public.merchant_statement(p_org uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_open bigint; v_lines jsonb;
begin
  perform app_private.require(auth.uid() is not null, 'sign in required', '42501');
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','finance']) or app_private.is_platform_role(array['owner','admin','finance']),
    'statements are available to organization owners, admins and finance', '42501');
  perform app_private.require(p_from <= p_to and p_to - p_from <= 366, 'statement period must be 1 to 366 days', '22023');
  select coalesce(sum(l.amount_cents), 0) into v_open from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
   where l.account_code = '1100' and l.organization_id = p_org and (e.posted_at at time zone 'America/Chicago')::date < p_from;
  select coalesce(jsonb_agg(x order by x->>'posted_at', x->>'entry_id'), '[]') into v_lines from (
    select jsonb_build_object('posted_at', e.posted_at, 'date', (e.posted_at at time zone 'America/Chicago')::date, 'entry_id', e.id, 'kind', e.kind,
             'order_id', e.order_id, 'merchant_reference', d.merchant_reference, 'memo', e.memo,
             'charge_cents', greatest(l.amount_cents, 0), 'credit_cents', greatest(-l.amount_cents, 0), 'simulated', e.simulated,
             'balance_cents', v_open + sum(l.amount_cents) over (order by e.posted_at, e.id, l.line_no)) x
      from public.journal_lines l join public.journal_entries e on e.id = l.entry_id left join public.delivery_orders d on d.id = e.order_id
     where l.account_code = '1100' and l.organization_id = p_org and (e.posted_at at time zone 'America/Chicago')::date between p_from and p_to) s;
  return jsonb_build_object('organization_id', p_org, 'from', p_from, 'to', p_to, 'currency', 'USD', 'opening_cents', v_open,
    'charges_cents', coalesce((select sum((x->>'charge_cents')::bigint) from jsonb_array_elements(v_lines) x), 0),
    'credits_cents', coalesce((select sum((x->>'credit_cents')::bigint) from jsonb_array_elements(v_lines) x), 0),
    'closing_cents', v_open + coalesce((select sum((x->>'charge_cents')::bigint - (x->>'credit_cents')::bigint) from jsonb_array_elements(v_lines) x), 0),
    'any_simulated', coalesce((select bool_or((x->>'simulated')::boolean) from jsonb_array_elements(v_lines) x), false), 'lines', v_lines);
end; $$;
revoke all on function public.merchant_statement(uuid, date, date) from public, anon;
grant execute on function public.merchant_statement(uuid, date, date) to authenticated;
