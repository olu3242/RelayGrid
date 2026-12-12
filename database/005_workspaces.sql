alter table public.organization_memberships drop constraint organization_memberships_role_check,
 add constraint organization_memberships_role_check check(role in ('owner','admin','dispatcher','courier','finance','viewer','customer','merchant'));

-- Store origin independently of future membership changes.
create table relay_pilot.requests(
 org uuid not null,job uuid not null,requester uuid not null,
 primary key(org,job)
);
revoke all on relay_pilot.requests from public,anon,authenticated;
create index requests_by_actor on relay_pilot.requests(org,requester,job);

-- Requesters receive a restricted projection without proof IDs, actors or journal data.
create function public.pilot_my_orders(tenant uuid,before_time timestamptz default null,before_job uuid default null,
 wanted_state text default null,page_size int default 20)
returns jsonb language sql stable security definer set search_path='' as $$
 with cards as materialized (
 select r.job,e.recorded_at created_at,e.payload->>'from' pickup,e.payload->>'to' dropoff,
 last.seq,last.state,(q.payload->>'cents')::int cents
 from relay_pilot.requests r
 join public.pilot_events e on e.org=r.org and e.job=r.job and e.seq=1
 left join public.pilot_events q on q.org=r.org and q.job=r.job and q.action='quote'
 cross join lateral (select a.seq,a.state from public.pilot_events a where a.org=r.org and a.job=r.job order by seq desc limit 1) last
 where r.org=tenant and r.requester=auth.uid() and exists(select from public.organization_memberships
 where organization_id=tenant and user_id=auth.uid() and role in ('merchant','customer'))
 and (before_time is null or (e.recorded_at,r.job)<(before_time,before_job))
 and (wanted_state is null or last.state=wanted_state)
 order by e.recorded_at desc,r.job desc limit 21
 ), visible as (
 select c.*,(select jsonb_agg(a.state order by a.seq) from public.pilot_events a
 where a.org=tenant and a.job=c.job and a.seq>c.seq-12) actions
 from cards c order by created_at desc,job desc limit 20)
 select jsonb_build_object('orders',coalesce(jsonb_agg(to_jsonb(visible) order by created_at desc,job desc),'[]'::jsonb),
 'has_more',(select count(*)>20 from cards)) from visible;
$$;
revoke all on function public.pilot_my_orders(uuid,timestamptz,uuid,text,int) from public,anon;
grant execute on function public.pilot_my_orders(uuid,timestamptz,uuid,text,int) to authenticated;

create function public.pilot_overview(tenant uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 with latest as (select distinct on(job) job,state from public.pilot_events where org=tenant order by job,seq desc)
 select jsonb_build_object('total',count(*),'waiting',count(*) filter(where state in ('draft','confirmed')),
 'held',count(*) filter(where state='on_hold'),'delivered',count(*) filter(where state='delivered'),
 'settled',count(*) filter(where state='settled'),'volume',(select coalesce(sum(debit),0) from public.pilot_journal where org=tenant))
 from latest;
$$;
revoke all on function public.pilot_overview(uuid) from public,anon;
grant execute on function public.pilot_overview(uuid) to authenticated;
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
   if prior.actor=uid and prior.action=command and (prior.payload=details or (command='create' and prior.payload-'requester_order'=details)) then return prior.state; end if;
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
 elsif member_role in ('owner','admin','dispatcher','customer','merchant') then
   if member_role in ('customer','merchant') then
     if command not in ('create','confirm','cancel') or (command<>'create' and not exists(
       select from relay_pilot.requests where org=tenant and job=ticket and requester=uid))
       then raise exception 'access denied'; end if;
   elsif command='confirm' and exists(select from relay_pilot.requests where org=tenant and job=ticket)
     then raise exception 'requester confirmation required';
   end if;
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
 if target='draft' and member_role in ('customer','merchant') then details:=details||'{"requester_order":true}'::jsonb; end if;
 insert into public.pilot_events(org,job,seq,actor,action,state,payload)
 values(tenant,ticket,revision+1,uid,command,target,details);
 if target='draft' and member_role in ('customer','merchant') then
   insert into relay_pilot.requests values(tenant,ticket,uid);
 end if;
 if target='settled' then
   select (payload->>'cents')::int into strict fee from public.pilot_events where org=tenant and job=ticket and action='quote';
   insert into public.pilot_journal values(tenant,ticket,revision+1,fee,fee*70/100,fee*18/100,
     fee-fee*70/100-fee*18/100,'simulation-v1');
 end if;
 return target;
end $$;
revoke all on function public.pilot_step(uuid,uuid,int,text,jsonb) from public,anon;
grant execute on function public.pilot_step(uuid,uuid,int,text,jsonb) to authenticated;
create or replace function public.pilot_order_page(
 tenant uuid, before_time timestamptz default null, before_job uuid default null,
 wanted_state text default null, page_size int default 20
) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
 if tenant is null or page_size is null or page_size not between 1 and 50
   or (before_time is null) <> (before_job is null)
   or wanted_state not in ('draft','quoted','confirmed','assigned','picked_up',
     'on_hold','return_authorized','failed','delivered','settled','cancelled')
 then raise exception 'invalid order page' using errcode='22023'; end if;

 with candidates as materialized (
   select first_event.job,first_event.recorded_at as created_at,
          first_event.payload->>'from' as pickup,first_event.payload->>'to' as dropoff,
          latest.seq,latest.state,
          case when latest.state='on_hold' then latest.payload->>'proof' end as incident
   from public.pilot_events first_event
   cross join lateral (
     select e.seq,e.state,e.payload from public.pilot_events e
     where e.org=tenant and e.job=first_event.job order by e.seq desc limit 1
   ) latest
   where first_event.org=tenant and first_event.seq=1
     and (before_time is null or (first_event.recorded_at,first_event.job)<(before_time,before_job))
     and (wanted_state is null or latest.state=wanted_state)
   order by first_event.recorded_at desc,first_event.job desc
   limit page_size+1
 ), visible as (
   select * from candidates order by created_at desc,job desc limit page_size
 ), cards as (
   select v.*,exists(select from public.pilot_events orig where orig.org=tenant and orig.job=v.job and orig.seq=1 and orig.payload ? 'requester_order') as requester_order,
     (select (e.payload->>'cents')::int from public.pilot_events e
       where e.org=tenant and e.job=v.job and e.seq=2 and e.action='quote') as cents,
     (select (e.payload->>'driver')::uuid from public.pilot_events e
       where e.org=tenant and e.job=v.job and e.action='assign' order by e.seq desc limit 1) as driver,
     (select jsonb_agg(e.action order by e.seq) from public.pilot_events e
       where e.org=tenant and e.job=v.job and e.seq>v.seq-12) as actions,
     case when j.job is not null then jsonb_build_object('debit',j.debit,'courier',j.courier,
       'operator_share',j.operator_share,'platform',j.platform,'policy',j.policy) end as journal
   from visible v left join public.pilot_journal j on j.org=tenant and j.job=v.job
 )
 select jsonb_build_object(
   'orders',coalesce(jsonb_agg(to_jsonb(cards) order by created_at desc,job desc),'[]'::jsonb),
   'has_more',(select count(*)>page_size from candidates))
 into result from cards;
 return result;
end $$;
revoke all on function public.pilot_order_page(uuid,timestamptz,uuid,text,int) from public,anon;
grant execute on function public.pilot_order_page(uuid,timestamptz,uuid,text,int) to authenticated;
