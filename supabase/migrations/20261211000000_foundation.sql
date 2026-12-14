create extension if not exists pgcrypto;
create table public.organizations (
 id uuid primary key default gen_random_uuid(),
 name text not null check (length(trim(name)) > 1),
 kind text not null check (kind in ('platform','merchant','fleet','territory_operator','enterprise')),
 created_at timestamptz not null default now()
);
create table public.organization_memberships (
 organization_id uuid not null references public.organizations(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 role text not null check (role in ('owner','admin','dispatcher','courier','finance','viewer')),
 created_at timestamptz not null default now(),
 primary key (organization_id,user_id)
);
create table public.territories (
 id uuid primary key default gen_random_uuid(),
 name text not null,
 country_code text not null default 'US',
 state_code text not null default 'TX',
 city text not null default 'San Antonio',
 operator_organization_id uuid references public.organizations(id),
 status text not null default 'draft' check (status in ('draft','pilot','suspended','active')),
 created_at timestamptz not null default now()
);
create table public.delivery_orders (
 id uuid primary key default gen_random_uuid(),
 organization_id uuid not null references public.organizations(id),
 requested_by uuid not null references auth.users(id),
 territory_id uuid references public.territories(id),
 status text not null default 'draft' check (status in ('draft','quoted','confirmed','assigned','picked_up','delivered','cancelled','failed')),
 pickup_address text not null,
 dropoff_address text not null,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create index delivery_orders_org_created_idx on public.delivery_orders(organization_id,created_at desc);
alter table public.organizations enable row level security;
alter table public.organization_memberships enable row level security;
alter table public.territories enable row level security;
alter table public.delivery_orders enable row level security;
create policy organizations_member_read on public.organizations for select to authenticated
 using (exists (select 1 from public.organization_memberships m where m.organization_id=id and m.user_id=(select auth.uid())));
create policy membership_self_read on public.organization_memberships for select to authenticated
 using (user_id=(select auth.uid()));
create policy territories_member_read on public.territories for select to authenticated
 using (operator_organization_id is not null and exists(select 1 from public.organization_memberships m where m.organization_id=operator_organization_id and m.user_id=(select auth.uid())));
create policy orders_member_read on public.delivery_orders for select to authenticated
 using (exists(select 1 from public.organization_memberships m where m.organization_id=delivery_orders.organization_id and m.user_id=(select auth.uid())));
revoke all on public.organizations, public.organization_memberships, public.territories, public.delivery_orders from anon;
grant select on public.organizations, public.organization_memberships, public.territories, public.delivery_orders to authenticated;
