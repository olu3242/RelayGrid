-- B32 founder economics: one versioned financial-assumptions registry (resolves L11) and the founder command-center
-- extension (today's business / money / risks / opportunities / founder income / AI workforce, briefing + weekly review).
-- Registry payloads mirror src/domains/economics/founder.ts (asserted equal in integration tests).

create table public.financial_assumption_versions (
  id uuid primary key default gen_random_uuid(),
  version text not null unique check (version ~ '^[a-z0-9][a-z0-9.-]{2,80}$'),
  label text not null check (length(label) between 3 and 200),
  kind text not null check (kind in ('planning','historical')),
  status text not null check (status in ('active','reference','retired')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and jsonb_typeof(payload->'lines') = 'array'),
  validation jsonb not null default '{}',
  created_by uuid, created_at timestamptz not null default now(),
  check (kind <> 'historical' or status <> 'active')
);
create unique index financial_assumptions_one_active on public.financial_assumption_versions((true)) where status = 'active';
create or replace function app_private.financial_assumptions_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'assumption versions are append-only' using errcode = '42501'; end if;
  if (new.version, new.label, new.kind, new.payload, new.validation, new.created_by, new.created_at)
     is distinct from (old.version, old.label, old.kind, old.payload, old.validation, old.created_by, old.created_at) then
    raise exception 'assumption versions are immutable; save a new version' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger financial_assumptions_guard before update or delete on public.financial_assumption_versions
  for each row execute function app_private.financial_assumptions_guard();
alter table public.financial_assumption_versions enable row level security;
revoke all on public.financial_assumption_versions from anon, authenticated;
grant select on public.financial_assumption_versions to authenticated;
create policy financial_assumptions_read on public.financial_assumption_versions for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','finance']));

-- Server-side double-counting rules (the TS validator is richer; these are the ones that must never be bypassed).
create or replace function app_private.assumption_errors(p jsonb) returns text[]
language sql immutable set search_path = '' as $$
  select array_remove(array[
    case when exists (select 1 from jsonb_array_elements(p->'lines') l group by l->>'category', l->>'scope' having count(*) > 1)
      then 'duplicate expense line' end,
    case when exists (select 1 from jsonb_array_elements(p->'lines') l where l->>'category' = 'payment_processing' and l->>'basis' <> 'pricing_policy')
      then 'payment processing double-counted outside the pricing policy' end,
    case when exists (select 1 from jsonb_array_elements(p->'lines') l where l->>'category' in ('fuel','maintenance','vehicle_operating') and l->>'basis' <> 'founder_per_mile')
      then 'vehicle costs must be founder_per_mile (courier vehicle costs are inside pay floors)' end,
    case when exists (select 1 from jsonb_array_elements(p->'lines') l where (l->>'amountCents')::numeric < 0 or (l->>'amountCents')::numeric <> trunc((l->>'amountCents')::numeric))
      then 'amounts must be non-negative integer cents' end
  ], null)
$$;

create or replace function public.save_financial_assumptions(p_version text, p_label text, p_kind text, p_payload jsonb, p_validation jsonb, p_activate boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_err text[] := app_private.assumption_errors(p_payload);
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin']), 'platform owner or admin only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(cardinality(v_err) = 0, 'assumptions rejected: ' || array_to_string(v_err, '; '), '22023');
  perform app_private.require(not p_activate or p_kind = 'planning', 'historical assumption sets cannot be active', '22023');
  perform app_private.require(not p_activate or coalesce((p_validation->>'errors')::int, 1) = 0, 'cannot activate an assumption set with validation errors', '22023');
  if p_activate then update public.financial_assumption_versions set status = 'reference' where status = 'active'; end if;
  insert into public.financial_assumption_versions (version, label, kind, status, payload, validation, created_by)
  values (p_version, p_label, p_kind, case when p_activate then 'active' else 'reference' end, p_payload, coalesce(p_validation, '{}'), app_private.actor_id())
  returning id into v_id;
  perform app_private.audit(app_private.platform_org_id(), 'financial_assumptions.saved', 'financial_assumption_version', v_id::text, null,
    jsonb_build_object('version', p_version, 'activated', p_activate));
  return v_id;
end; $$;
revoke all on function public.save_financial_assumptions(text, text, text, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.save_financial_assumptions(text, text, text, jsonb, jsonb, boolean) to authenticated, service_role;

insert into public.financial_assumption_versions (version, label, kind, status, payload, validation) values
('fa-planning-conservative-v1', 'Conservative planning scenario ($1,200/mo fixed overhead)', 'planning', 'active', '{"lines":[{"category":"commercial_insurance","scope":"general liability + hired/non-owned auto","basis":"fixed","amountCents":25000,"note":"estimate; no quote obtained"},{"category":"commercial_insurance","scope":"cargo per order","basis":"pricing_policy","amountCents":0,"note":"insurance_cents_per_order in pricing policy"},{"category":"vehicle_insurance_allocation","scope":"founder personal auto business-use rider","basis":"founder_fixed","amountCents":9000,"note":"founder-borne estimate"},{"category":"registration_compliance","scope":"LLC, permits, registered agent","basis":"fixed","amountCents":4000,"note":"estimate"},{"category":"software_hosting","scope":"app hosting","basis":"fixed","amountCents":6000,"note":"estimate; free tiers may apply"},{"category":"database_services","scope":"managed Postgres","basis":"fixed","amountCents":2500,"note":"estimate"},{"category":"mapping","scope":"routing/geocoding tier","basis":"fixed","amountCents":3000,"note":"estimate; OSRM self-host is $0 + hosting"},{"category":"communication","scope":"phone, data, SMS","basis":"fixed","amountCents":6000,"note":"estimate"},{"category":"ai_inference","scope":"model inference","basis":"fixed","amountCents":0,"note":"disabled by default; deterministic fallback"},{"category":"payment_processing","scope":"card processing","basis":"pricing_policy","amountCents":0,"note":"processing_fee_bps + fixed in pricing policy"},{"category":"screening","scope":"courier background checks (~3/mo)","basis":"fixed","amountCents":10500,"note":"estimate; no vendor contracted"},{"category":"accounting","scope":"bookkeeping + tax prep allocation","basis":"fixed","amountCents":15000,"note":"estimate"},{"category":"vehicle_operating","scope":"founder depreciation + tyres","basis":"founder_per_mile","amountCents":12,"note":"cents per mile, founder-borne"},{"category":"fuel","scope":"founder fuel","basis":"founder_per_mile","amountCents":13,"note":"cents per mile at ~25 mpg, $3.25/gal"},{"category":"maintenance","scope":"founder maintenance","basis":"founder_per_mile","amountCents":7,"note":"cents per mile"},{"category":"merchant_acquisition","scope":"samples, local listings, collateral","basis":"fixed","amountCents":30000,"note":"estimate; no paid outreach authorized"},{"category":"refunds","scope":"refunds + credits","basis":"pricing_policy","amountCents":0,"note":"exception_reserve_bps in pricing policy"},{"category":"disputes","scope":"dispute losses","basis":"pricing_policy","amountCents":0,"note":"exception_reserve_bps in pricing policy"},{"category":"working_capital","scope":"cost of financing receivables","basis":"working_capital_rate","amountCents":0,"note":"annual bps; founder-funded at 0%"},{"category":"contingency","scope":"unplanned costs","basis":"fixed","amountCents":18000,"note":"~17.6% of other fixed lines"}],"reserveMonthsOfFixedOverhead":2,"reserveBuildMonths":6,"taxSetAsideBps":2500,"adminHoursPerDay":{"A":1.5,"B":2,"C":5},"tipCentsPerDelivery":0}', '{"errors":0,"issues":[]}'),
('fa-historical-synthetic-seed-560', 'Historical synthetic seed ($560/mo: local demo fixed_costs)', 'historical', 'reference', '{"lines":[{"category":"commercial_insurance","scope":"commercial auto + cargo insurance (seed)","basis":"fixed","amountCents":45000,"note":"seed row"},{"category":"software_hosting","scope":"software & hosting (seed)","basis":"fixed","amountCents":0,"note":"seed row"},{"category":"communication","scope":"phone & data (seed)","basis":"fixed","amountCents":6000,"note":"seed row"},{"category":"accounting","scope":"bookkeeping (seed)","basis":"fixed","amountCents":5000,"note":"seed row"},{"category":"payment_processing","scope":"card processing","basis":"pricing_policy","amountCents":0,"note":"pricing policy"},{"category":"fuel","scope":"founder fuel","basis":"founder_per_mile","amountCents":13,"note":"cents per mile"},{"category":"vehicle_operating","scope":"founder depreciation + tyres","basis":"founder_per_mile","amountCents":12,"note":"cents per mile"},{"category":"maintenance","scope":"founder maintenance","basis":"founder_per_mile","amountCents":7,"note":"cents per mile"}],"reserveMonthsOfFixedOverhead":2,"reserveBuildMonths":6,"taxSetAsideBps":2500,"adminHoursPerDay":{"A":1.5,"B":2,"C":5},"tipCentsPerDelivery":0}', '{"errors":0,"issues":[]}');

-- Founder command-center extension. Live records only; every block states its source.
create or replace function public.command_center_extended(p_day date default (now() at time zone 'America/Chicago')::date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_from timestamptz := (p_day::timestamp at time zone 'America/Chicago');
  v_to timestamptz := ((p_day + 1)::timestamp at time zone 'America/Chicago');
  v_mfrom timestamptz := (date_trunc('month', p_day)::timestamp at time zone 'America/Chicago');
  v_wfrom timestamptz := ((p_day - 6)::timestamp at time zone 'America/Chicago');
  r jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','finance','dispatcher']), 'platform staff only');
  select jsonb_build_object(
    'money', jsonb_build_object(
      'merchant_receivables_cents', coalesce((select sum(amount_cents) from public.journal_lines where account_code = '1100'), 0),
      'courier_payable_cents', coalesce(-(select sum(amount_cents) from public.journal_lines where account_code = '2000'), 0),
      'tips_payable_cents', coalesce(-(select sum(amount_cents) from public.journal_lines where account_code = '2300'), 0),
      'return_charges_mtd_cents', coalesce((select sum(-l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
          where e.kind = 'return_charge' and l.account_code = '4000' and e.posted_at >= v_mfrom and e.posted_at < v_to), 0),
      'returns_on_hold', (select count(*) from public.return_assessments where status = 'open' and decision in ('hold','platform_review')),
      'returns_awaiting_billing', (select count(*) from public.return_assessments where status = 'open' and decision = 'charge_merchant')),
    'risks', jsonb_build_object(
      'routes_failing_economics', (select count(*) from public.routes where status in ('planned','offered') and economic_status in ('deferred','rejected')),
      'routes_starting_unassigned_2h', (select count(*) from public.routes where status in ('planned','offered') and planned_start < now() + interval '2 hours'),
      'failed_orders_open', (select count(*) from public.delivery_orders where status = 'failed'),
      'sla_breaches', (select count(*) from public.exceptions where status in ('open','acknowledged') and due_at < now()),
      'merchant_concentration_top_share', (select round(max(n)::numeric / nullif(sum(n), 0), 3) from (select organization_id, count(*) n from public.delivery_orders
          where created_at >= v_mfrom and status not in ('draft','quoted','cancelled') group by 1) x),
      'courier_documents_expiring_30d', (select count(*) from public.courier_profiles where eligibility_expires_on < current_date + 30)),
    'opportunities', jsonb_build_object(
      'prospects_interested', (select count(*) from public.merchant_prospects where validation_stage in ('INTERESTED','PRICE_ACCEPTED')),
      'pilot_commitments', (select count(*) from public.merchant_prospects where validation_stage in ('PILOT_COMMITTED','ACTIVE')),
      'orders_awaiting_consolidation', (select count(*) from public.delivery_orders where status = 'ready_for_pickup' and route_id is null),
      'inbound_interest_7d', (select count(*) from public.merchant_prospects where source = 'landing' and created_at >= v_wfrom)),
    'founder_income', jsonb_build_object(
      'founder_driving_mtd_cents', coalesce((select sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
          join public.courier_profiles cp on cp.user_id = l.courier_user_id and cp.is_founder
          where l.account_code = '5000' and e.posted_at >= v_mfrom and e.posted_at < v_to), 0),
      'basis', 'founder courier accruals (5000) MTD; owner distributions are not recorded in the ledger and are estimated in the economics workspace'),
    'ai_workforce', coalesce((select jsonb_object_agg(agent_code, s) from (
        select d.code agent_code, jsonb_build_object('enabled', d.enabled,
          'runs_today', (select count(*) from public.agent_runs r where r.agent_code = d.code and r.created_at >= v_from and r.created_at < v_to),
          'denied_today', (select count(*) from public.agent_runs r where r.agent_code = d.code and r.status = 'denied' and r.created_at >= v_from and r.created_at < v_to),
          'escalated_open', (select count(*) from public.agent_runs r where r.agent_code = d.code and r.status = 'escalated'
             and not exists (select 1 from public.agent_run_reviews v where v.run_id = r.id))) s
        from public.agent_definitions d) a), '{}'),
    'week', jsonb_build_object(
      'from', p_day - 6, 'to', p_day,
      'delivered', (select count(distinct e.order_id) from public.order_events e where e.to_status = 'delivered' and e.created_at >= v_wfrom and e.created_at < v_to),
      'failed', (select count(distinct e.order_id) from public.order_events e where e.to_status = 'failed' and e.created_at >= v_wfrom and e.created_at < v_to),
      'revenue_cents', coalesce((select -sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
          where l.account_code = '4000' and e.posted_at >= v_wfrom and e.posted_at < v_to), 0),
      'courier_comp_cents', coalesce((select sum(l.amount_cents) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
          where l.account_code = '5000' and e.posted_at >= v_wfrom and e.posted_at < v_to), 0),
      'exceptions_opened', (select count(*) from public.exceptions where created_at >= v_wfrom and created_at < v_to),
      'exceptions_resolved', (select count(*) from public.exceptions where resolved_at >= v_wfrom and resolved_at < v_to),
      'routes_completed', (select count(*) from public.routes where status = 'completed' and updated_at >= v_wfrom and updated_at < v_to)),
    'source', 'live database records only; no demonstration fallback') into r;
  return r;
end; $$;
revoke all on function public.command_center_extended(date) from public, anon;
grant execute on function public.command_center_extended(date) to authenticated;
