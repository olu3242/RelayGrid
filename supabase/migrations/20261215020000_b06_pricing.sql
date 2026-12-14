-- B06: versioned pricing / compensation policies and immutable quotes. Computation happens in the
-- deterministic TS engine (src/domains/pricing); the database stores versions, enforces policy
-- invariants and protects courier floors at offer time (B09).

create table public.pricing_policies (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('merchant_pricing','courier_compensation','allocation_hypothesis')),
  version text not null unique check (version ~ '^[a-z0-9][a-z0-9.-]{2,60}$'),
  status text not null default 'draft' check (status in ('draft','active','retired')),
  binding boolean not null default false,
  params jsonb not null check (jsonb_typeof(params) = 'object'),
  notes text,
  created_at timestamptz not null default now(),
  activated_at timestamptz, activated_by uuid references auth.users(id) on delete set null,
  -- D-002: the allocation split is a simulation hypothesis and can never become binding or active.
  constraint allocation_hypothesis_never_binding check (kind <> 'allocation_hypothesis' or (binding = false and status <> 'active'))
);
create unique index pricing_policies_one_active on public.pricing_policies(kind) where status = 'active';
alter table public.pricing_policies enable row level security;
revoke all on public.pricing_policies from anon, authenticated;
grant select on public.pricing_policies to authenticated;
create policy pricing_policies_read on public.pricing_policies for select to authenticated using (app_private.current_user_active());
create trigger pricing_policies_params_immutable before update on public.pricing_policies
  for each row when (old.params is distinct from new.params or old.kind is distinct from new.kind or old.version is distinct from new.version)
  execute function app_private.append_only();

insert into public.pricing_policies (kind, version, status, binding, params, notes, activated_at) values
('merchant_pricing', 'pilot-pricing-v1', 'active', true, '{
  "base_cents": 799, "per_loaded_mile_cents": 125, "per_extra_stop_cents": 350, "per_extra_package_cents": 100,
  "heavy_threshold_grams": 9000, "heavy_surcharge_cents": 300, "express_multiplier_bps": 15000, "scheduled_discount_bps": 0,
  "minimum_price_cents": 999, "included_wait_minutes": 5, "wait_cents_per_minute": 40,
  "processing_fee_bps": 290, "processing_fee_fixed_cents": 30, "insurance_cents_per_order": 35, "exception_reserve_bps": 200,
  "detour_factor_bps": 13000, "avg_speed_mph": 22, "service_minutes_per_stop": 6
}', 'San Antonio pilot list pricing. Pilot hypothesis pending real operating data.', now()),
('courier_compensation', 'pilot-courier-comp-v1', 'active', true, '{
  "base_cents": 500, "per_total_mile_cents": 95, "per_minute_cents": 20, "per_extra_stop_cents": 150,
  "min_guaranteed_cents": 700, "min_cents_per_total_mile": 110, "min_est_net_hourly_cents": 2000,
  "default_vehicle_cost_cents_per_mile": 32, "max_unpaid_repositioning_miles": 5, "max_expected_wait_minutes": 15,
  "min_platform_contribution_cents": 100, "min_platform_contribution_bps": 1000
}', 'Courier floors exclude tips. Vehicle cost is a configurable estimate, not a reimbursement rate.', now()),
('allocation_hypothesis', 'alloc-70-18-12-hypothesis', 'draft', false,
 '{"courier_bps": 7000, "platform_bps": 1800, "territory_operator_bps": 1200}',
 'D-002: simulation hypothesis only. Cannot be activated or made binding (DB constraint).', null);

create or replace function public.active_policy(p_kind text) returns public.pricing_policies
language sql stable security definer set search_path = '' as $$
  select * from public.pricing_policies where kind = p_kind and status = 'active'
$$;
revoke all on function public.active_policy(text) from public, anon;
grant execute on function public.active_policy(text) to authenticated, service_role;

create or replace function public.activate_pricing_policy(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.pricing_policies;
begin
  perform app_private.require(app_private.is_platform_staff() or (select auth.uid()) is null, 'platform staff only');
  perform app_private.assert_privileged_session();
  select * into v from public.pricing_policies where id = p_id for update;
  perform app_private.require(found and v.status = 'draft', 'only draft policies can be activated', '22023');
  update public.pricing_policies set status = 'retired' where kind = v.kind and status = 'active';
  update public.pricing_policies set status = 'active', binding = true, activated_at = now(), activated_by = (select auth.uid()) where id = p_id;
  perform app_private.audit(null, 'pricing_policy.activated', 'pricing_policy', p_id::text, null, jsonb_build_object('version', v.version));
end; $$;
revoke all on function public.activate_pricing_policy(uuid) from public, anon;
grant execute on function public.activate_pricing_policy(uuid) to authenticated, service_role;

create table public.order_quotes (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.delivery_orders(id) on delete cascade,
  organization_id uuid not null,
  pricing_version text not null, compensation_version text not null,
  inputs jsonb not null, breakdown jsonb not null,
  price_cents int not null check (price_cents >= 0),
  courier_pay_cents int not null check (courier_pay_cents >= 0),
  variable_costs_cents int not null check (variable_costs_cents >= 0),
  contribution_cents int not null,
  distance_source text not null check (distance_source in ('approximate','simulated','provider')),
  economically_viable boolean not null,
  valid_until timestamptz not null,
  created_by uuid, created_at timestamptz not null default now()
);
create index order_quotes_order_idx on public.order_quotes(order_id, created_at desc);
alter table public.order_quotes enable row level security;
revoke all on public.order_quotes from anon, authenticated;
grant select on public.order_quotes to authenticated;
create policy order_quotes_read on public.order_quotes for select to authenticated
  using (exists (select 1 from public.delivery_orders o where o.id = order_quotes.order_id));
create trigger order_quotes_append_only before update or delete on public.order_quotes
  for each row when (pg_trigger_depth() < 1) execute function app_private.append_only();
alter table public.delivery_orders add constraint delivery_orders_current_quote_fk
  foreign key (current_quote_id) references public.order_quotes(id) deferrable initially deferred;

-- Trusted server path only: the TS engine computes; this persists and moves draft -> quoted atomically.
create or replace function public.record_quote(p_order_id uuid, p_expected_version int, p_quote jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_id uuid;
begin
  perform app_private.require((select auth.uid()) is null, 'quotes are recorded by the pricing service only');
  select * into v_o from public.delivery_orders where id = p_order_id for update;
  perform app_private.require(found, 'order not found', 'P0002');
  perform app_private.require(v_o.version = p_expected_version, 'version conflict', '40001');
  perform app_private.require(v_o.status = 'draft', format('cannot quote an order in status %s', v_o.status), '22023');
  perform app_private.require(p_quote->>'pricing_version' = (public.active_policy('merchant_pricing')).version
    and p_quote->>'compensation_version' = (public.active_policy('courier_compensation')).version, 'quote computed with inactive policy', '22023');
  insert into public.order_quotes (order_id, organization_id, pricing_version, compensation_version, inputs, breakdown, price_cents,
    courier_pay_cents, variable_costs_cents, contribution_cents, distance_source, economically_viable, valid_until, created_by)
  values (v_o.id, v_o.organization_id, p_quote->>'pricing_version', p_quote->>'compensation_version', p_quote->'inputs', p_quote->'breakdown',
    (p_quote->>'price_cents')::int, (p_quote->>'courier_pay_cents')::int, (p_quote->>'variable_costs_cents')::int,
    (p_quote->>'contribution_cents')::int, p_quote->>'distance_source', (p_quote->>'economically_viable')::boolean,
    now() + interval '30 minutes', app_private.actor_id())
  returning id into v_id;
  update public.delivery_orders set current_quote_id = v_id, quoted_price_cents = (p_quote->>'price_cents')::int,
    status = 'quoted', version = version + 1 where id = p_order_id;
  perform app_private.record_order_event(v_o, 'draft', 'quoted', 'status_changed', 'system', null, null,
    jsonb_build_object('quote_id', v_id, 'price_cents', (p_quote->>'price_cents')::int,
                       'economically_viable', (p_quote->>'economically_viable')::boolean));
  return v_id;
end; $$;
revoke all on function public.record_quote(uuid, int, jsonb) from public, anon, authenticated;
grant execute on function public.record_quote(uuid, int, jsonb) to service_role;

-- Confirming requires a fresh quote; an economically non-viable quote cannot be confirmed (held for remediation).
create or replace function app_private.order_transition_guard(p_order public.delivery_orders, p_to text) returns void
language plpgsql stable security definer set search_path = '' as $$
declare q public.order_quotes;
begin
  if p_to = 'confirmed' then
    select * into q from public.order_quotes where id = p_order.current_quote_id;
    perform app_private.require(found and q.valid_until > now(), 'quote expired; re-quote required', '22023');
    perform app_private.require(q.economically_viable, 'quote fails economic constraints; batch, reschedule or reprice first', '22023');
  end if;
end; $$;
