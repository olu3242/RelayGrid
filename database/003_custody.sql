-- Only an active assignment gives a courier access to that job's history.
create schema relay_pilot;
revoke all on schema relay_pilot from public, anon, authenticated;
grant usage on schema relay_pilot to authenticated;

create index pilot_assignment_idx on public.pilot_events(org, job, seq desc) where action='assign';

-- A failed pickup, evidenced return, or delivery closes a reservation.
-- Review, resume, and authorization to return do not release capacity.
create view relay_pilot.reservations as
 select a.org,a.job,(a.payload->>'driver')::uuid as driver
 from public.pilot_events a
 where a.action='assign' and not exists(
   select from public.pilot_events b where b.org=a.org and b.job=a.job
     and b.seq>a.seq and b.state in ('failed','delivered'));
revoke all on relay_pilot.reservations from public, anon, authenticated;

create function relay_pilot.can_read(tenant uuid, ticket uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
   select from public.organization_memberships m
   where m.organization_id=tenant and m.user_id=auth.uid()
   and (m.role in ('admin','owner','finance','dispatcher','viewer') or
     (m.role='courier' and exists(
       select from relay_pilot.reservations r
       where r.org=tenant and r.job=ticket and r.driver=m.user_id)))
 );
$$;
revoke all on function relay_pilot.can_read(uuid,uuid) from public,anon;
grant execute on function relay_pilot.can_read(uuid,uuid) to authenticated;
alter policy pilot_read on public.pilot_events using (relay_pilot.can_read(org,job));

create function public.pilot_available_couriers(tenant uuid)
returns table(driver uuid) language sql stable security definer set search_path='' as $$
 select m.user_id from public.organization_memberships m
 where m.organization_id=tenant and m.role='courier'
 and exists(select from public.organization_memberships caller
   where caller.organization_id=tenant and caller.user_id=auth.uid()
     and caller.role in ('dispatcher','owner','admin'))
 and not exists(select from relay_pilot.reservations r where r.org=tenant and r.driver=m.user_id)
 order by m.user_id;
$$;
revoke all on function public.pilot_available_couriers(uuid) from public,anon;
grant execute on function public.pilot_available_couriers(uuid) to authenticated;

create or replace function public.pilot_step(tenant uuid, ticket uuid, revision int, command text, details jsonb default '{}')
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
 elsif command in ('pickup','deliver','fail','incident','return') and member_role='courier' then
   select (payload->>'driver')::uuid into driver from public.pilot_events
     where org=tenant and job=ticket and action='assign' order by seq desc limit 1;
   if driver is distinct from uid or jsonb_typeof(details->'proof') is distinct from 'string' or coalesce(details->>'proof','') !~ '^[A-Za-z0-9_-]{6,64}$' then
     raise exception 'assigned courier and evidence required';
   end if;
   target:=case current_state||'/'||command
    when 'assigned/pickup' then 'picked_up' when 'picked_up/deliver' then 'delivered'
    when 'picked_up/incident' then 'on_hold'
    when 'return_authorized/return' then 'failed'
    when 'assigned/fail' then 'failed' end;
 elsif member_role in ('owner','admin','dispatcher') then
   target:=case current_state||'/'||command
    when 'new/create' then 'draft' when 'draft/quote' then 'quoted'
    when 'quoted/confirm' then 'confirmed' when 'confirmed/assign' then 'assigned'
    when 'on_hold/resume' then 'picked_up'
    when 'on_hold/authorize_return' then 'return_authorized'
    when 'failed/retry' then 'confirmed' when 'draft/cancel' then 'cancelled'
    when 'quoted/cancel' then 'cancelled' when 'confirmed/cancel' then 'cancelled' end;
   if target='draft' and (coalesce(details->>'from','') !~ '^SAT-[1-9]$' or
     coalesce(details->>'to','') !~ '^SAT-[1-9]$' or details->>'from'=details->>'to'
     or not exists(select from public.territories where id=(details->>'territory')::uuid
       and operator_organization_id=tenant and status='pilot' and city='San Antonio' and state_code='TX' and country_code='US'))
   then raise exception 'invalid pilot lane'; end if;
   if target='quoted' and coalesce(details->>'cents','') !~ '^[1-9][0-9]{2,6}$' then raise exception 'invalid quote'; end if;
   if target='assigned' and not exists(select from public.organization_memberships where organization_id=tenant
     and user_id=(details->>'driver')::uuid and role='courier' for share) then raise exception 'invalid driver'; end if;
 end if;
 if target='assigned' then
   driver:=(details->>'driver')::uuid;
   perform pg_advisory_xact_lock(hashtextextended(driver::text,1));
   if exists(select from relay_pilot.reservations r where r.org=tenant and r.driver=(details->>'driver')::uuid)
     then raise exception 'courier busy'; end if;
 end if;
 if command in ('pickup','deliver','fail','incident','return') and target is not null
    and exists(select from public.pilot_events e where e.org=tenant and e.job=ticket
       and e.action in ('pickup','deliver','fail','incident','return')
       and e.payload->>'proof'=details->>'proof') then
   raise exception 'distinct proof required';
 end if;
 if target is null then raise exception 'transition denied'; end if;
 -- Do not accept extra unvalidated fields on the event stream.
 if (details - (case command
   when 'create' then array['from','to','territory']
   when 'quote' then array['cents']
   when 'assign' then array['driver']
   when 'pickup' then array['proof']
   when 'deliver' then array['proof']
   when 'fail' then array['proof']
   when 'incident' then array['proof']
   when 'return' then array['proof']
   else array[]::text[] end)) <> '{}'::jsonb then raise exception 'unexpected fields'; end if;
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
