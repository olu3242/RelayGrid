-- Isolated synthetic jobs. No dispatch, payment or outbox integration.
create table public.pilot_events (
 org uuid not null references public.organizations,
 job uuid not null, seq int not null check(seq>0),
 actor uuid not null, action text not null, state text not null,
 payload jsonb not null, recorded_at timestamptz not null default clock_timestamp(),
 primary key(org,job,seq)
);
create table public.pilot_journal (
 org uuid not null, job uuid not null, seq int not null,
 debit int not null check(debit>0), courier int not null check(courier>=0),
 operator_share int not null check(operator_share>=0), platform int not null check(platform>=0),
 policy text not null, primary key(org,job),
 foreign key(org,job,seq) references public.pilot_events,
 check(debit=courier+operator_share+platform)
);
alter table public.pilot_events enable row level security;
alter table public.pilot_journal enable row level security;
revoke all on public.pilot_events, public.pilot_journal from public,anon,authenticated;
grant select on public.pilot_events, public.pilot_journal to authenticated;
create policy pilot_read on public.pilot_events for select to authenticated using
(exists(select from public.organization_memberships where organization_id=org and user_id=auth.uid()));
create policy journal_read on public.pilot_journal for select to authenticated using
(exists(select from public.organization_memberships where organization_id=org and user_id=auth.uid() and role in ('finance','admin','owner')));

create function public.pilot_step(tenant uuid, ticket uuid, revision int, command text, details jsonb default '{}')
returns text language plpgsql security definer set search_path='' as $$
declare
 uid uuid := auth.uid();
 member_role text;
 last_event public.pilot_events;
 prior public.pilot_events;
 current_state text;
 target text;
 driver uuid;
 fee int;
begin
 select role into member_role from public.organization_memberships
 where organization_id=tenant and user_id=uid for share;
 if member_role is null or member_role='viewer' then raise exception 'access denied'; end if;
 if ticket is null or revision is null or revision<0 or command is null or
    jsonb_typeof(details) is distinct from 'object' or length(details::text)>1024 then
   raise exception 'invalid request';
 end if;
 perform pg_advisory_xact_lock(hashtextextended(tenant::text||ticket::text,0));
 select * into last_event from public.pilot_events where org=tenant and job=ticket order by seq desc limit 1;
 if coalesce(last_event.seq,0)<>revision then
   select * into prior from public.pilot_events where org=tenant and job=ticket and seq=revision+1;
   if prior.actor=uid and prior.action=command and prior.payload=details then return prior.state; end if;
   raise exception 'revision conflict';
 end if;
 current_state:=coalesce(last_event.state,'new');
 if command='settle' and current_state='delivered' and member_role='finance' then
   target:='settled';
 elsif command in ('pickup','deliver','fail') and member_role='courier' then
   select (payload->>'driver')::uuid into driver from public.pilot_events
     where org=tenant and job=ticket and action='assign' order by seq desc limit 1;
   if driver is distinct from uid or coalesce(details->>'proof','') !~ '^[A-Za-z0-9_-]{6,64}$' then
     raise exception 'assigned courier and evidence required';
   end if;
   target:=case current_state||'/'||command
    when 'assigned/pickup' then 'picked_up' when 'picked_up/deliver' then 'delivered'
    when 'assigned/fail' then 'failed' end;
 elsif member_role in ('owner','admin','dispatcher') then
   target:=case current_state||'/'||command
    when 'new/create' then 'draft' when 'draft/quote' then 'quoted'
    when 'quoted/confirm' then 'confirmed' when 'confirmed/assign' then 'assigned'
    when 'failed/retry' then 'confirmed' when 'draft/cancel' then 'cancelled'
    when 'quoted/cancel' then 'cancelled' when 'confirmed/cancel' then 'cancelled' end;
   if target='draft' and (coalesce(details->>'from','') !~ '^SAT-[1-9]$' or
     coalesce(details->>'to','') !~ '^SAT-[1-9]$' or details->>'from'=details->>'to'
     or not exists(select from public.territories where id=(details->>'territory')::uuid
       and operator_organization_id=tenant and status='pilot' and city='San Antonio' and state_code='TX' and country_code='US'))
   then raise exception 'invalid pilot lane'; end if;
   if target='quoted' and coalesce(details->>'cents','') !~ '^[1-9][0-9]{2,6}$' then raise exception 'invalid quote'; end if;
   if target='assigned' and not exists(select from public.organization_memberships where organization_id=tenant
     and user_id=(details->>'driver')::uuid and role='courier') then raise exception 'invalid driver'; end if;
 end if;
 if target='assigned' then
   driver:=(details->>'driver')::uuid;
   perform pg_advisory_xact_lock(hashtextextended(driver::text,1));
   if exists(select from public.pilot_events a where a.org=tenant and a.action='assign'
     and (a.payload->>'driver')::uuid=driver and not exists(
       select from public.pilot_events b where b.org=tenant and b.job=a.job and b.seq>a.seq
        and b.state in ('failed','delivered'))) then raise exception 'courier busy'; end if;
 end if;
 if target='delivered' and details->>'proof'=last_event.payload->>'proof' then
   raise exception 'distinct proof required';
 end if;
 if target is null then raise exception 'transition denied'; end if;
 if target in ('assigned','picked_up') then
   perform 1 from public.territories t join public.pilot_events e on t.id=(e.payload->>'territory')::uuid
    where e.org=tenant and e.job=ticket and e.seq=1 and t.status='pilot' and t.operator_organization_id=tenant for share of t;
   if not found then raise exception 'pilot suspended'; end if;
 end if;
 insert into public.pilot_events(org,job,seq,actor,action,state,payload)
 values(tenant,ticket,revision+1,uid,command,target,details);
 if target='settled' then
   select (payload->>'cents')::int into strict fee from public.pilot_events where org=tenant and job=ticket and action='quote';
   insert into public.pilot_journal values(tenant,ticket,revision+1,fee,fee*70/100,fee*18/100,
     fee-fee*70/100-fee*18/100,'simulation-v1');
 end if;
 return target;
end $$;
revoke all on function public.pilot_step(uuid,uuid,int,text,jsonb) from public,anon;
grant execute on function public.pilot_step(uuid,uuid,int,text,jsonb) to authenticated;
