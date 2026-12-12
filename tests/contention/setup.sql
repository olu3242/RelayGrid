-- Disposable staging fixture. No credentials, email, outward messages or payment APIs.
begin;
create schema rg_race;
revoke all on schema rg_race from public,anon,authenticated;
create table rg_race.fixture as
select gen_random_uuid() org,gen_random_uuid() dispatcher,gen_random_uuid() courier,
 gen_random_uuid() finance,gen_random_uuid() territory,gen_random_uuid() a,gen_random_uuid() b;
do $$
declare f rg_race.fixture; j uuid;
begin
 select * into strict f from rg_race.fixture;
 insert into auth.users(id) values(f.dispatcher),(f.courier),(f.finance);
 insert into public.organizations(id,name,kind) values(f.org,'Contention test','platform');
 insert into public.organization_memberships(organization_id,user_id,role) values
 (f.org,f.dispatcher,'dispatcher'),(f.org,f.courier,'courier'),(f.org,f.finance,'finance');
 insert into public.territories(id,name,operator_organization_id,status) values(f.territory,'Test',f.org,'pilot');
 perform set_config('request.jwt.claim.sub',f.dispatcher::text,true);
 set local role authenticated;
 foreach j in array array[f.a,f.b] loop
  perform public.pilot_step(f.org,j,0,'create',jsonb_build_object('territory',f.territory,'from','SAT-1','to','SAT-2'));
  perform public.pilot_step(f.org,j,1,'quote','{"cents":1237}');
  perform public.pilot_step(f.org,j,2,'confirm');
 end loop;
 reset role;
end $$;

-- Call in independent read-committed sessions. Only a verified advisory-lock
-- waiter counts as contention. A serial pass is inconclusive.
create function rg_race.attempt(operation text,leader boolean)
returns table(outcome text,blocked_peer boolean) language plpgsql security invoker as $$
declare f rg_race.fixture;
begin
 select * into strict f from rg_race.fixture;
 if operation not in ('assign','settle') then raise exception 'unknown operation'; end if;
 perform set_config('request.jwt.claim.sub',
   case when operation='assign' then f.dispatcher else f.finance end::text,true);
 set local role authenticated;
 begin
  if operation='assign' then
   outcome:=public.pilot_step(f.org,case when leader then f.a else f.b end,3,'assign',jsonb_build_object('driver',f.courier));
  else
   outcome:=public.pilot_step(f.org,f.a,6,'settle');
  end if;
 exception when raise_exception then
  if operation<>'assign' or leader or sqlerrm<>'courier busy' then raise; end if;
  outcome:=sqlerrm;
 end;
 reset role;
 if leader then
  for i in 1..160 loop
   select exists(select from pg_locks ours join pg_locks peer using(locktype,database,classid,objid,objsubid)
     where ours.pid=pg_backend_pid() and ours.locktype='advisory' and ours.granted
     and peer.pid<>ours.pid and not peer.granted) into blocked_peer;
   exit when blocked_peer;
   perform pg_sleep(0.05);
  end loop;
 end if;
 return next;
end $$;
revoke all on function rg_race.attempt(text,boolean) from public,anon,authenticated;
commit;
