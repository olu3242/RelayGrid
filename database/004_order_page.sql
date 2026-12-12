-- Creation order is immutable even if the job advances while paging.
create index pilot_created_idx on public.pilot_events(org,recorded_at desc,job desc)
 where seq=1;

-- Read a consistent page in one statement. Both event and journal RLS apply.
create function public.pilot_order_page(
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
   select v.*,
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
