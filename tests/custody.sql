begin;
-- All fixtures and test helpers are rolled back.
create function pg_temp.reject_step(o uuid,j uuid,n int,cmd text,args jsonb,reason text)
returns void language plpgsql as $$
begin
 perform public.pilot_step(o,j,n,cmd,args);
 raise exception 'unexpected success for %',cmd;
exception when raise_exception then
 if sqlerrm<>reason then raise; end if;
end $$;

do $$
declare
 o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); c uuid:=gen_random_uuid();
 f uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); t uuid:=gen_random_uuid();
 j uuid:=gen_random_uuid(); k uuid:=gen_random_uuid(); x uuid;
begin
 insert into auth.users(id) values(d),(c),(f),(other);
 insert into public.organizations(id,name,kind) values(o,'Custody test','platform');
 insert into public.organization_memberships(organization_id,user_id,role)
 values(o,d,'dispatcher'),(o,c,'courier'),(o,f,'finance'),(o,other,'courier');
 insert into public.territories(id,name,status,operator_organization_id) values(t,'Pilot','pilot',o);
 perform set_config('request.jwt.claim.sub',d::text,true);
 set local role authenticated;
 foreach x in array array[j,k] loop
  perform public.pilot_step(o,x,0,'create',jsonb_build_object('territory',t,'from','SAT-2','to','SAT-3'));
  perform public.pilot_step(o,x,1,'quote','{"cents":1237}');
  perform public.pilot_step(o,x,2,'confirm');
 end loop;
 if (select count(*) from public.pilot_available_couriers(o))<>2 then raise exception 'roster'; end if;
 perform public.pilot_step(o,j,3,'assign',jsonb_build_object('driver',c));
 perform set_config('request.jwt.claim.sub',other::text,true);
 if exists(select from public.pilot_events where org=o) or exists(select from public.pilot_available_couriers(o))
 then raise exception 'unassigned access'; end if;
 perform set_config('request.jwt.claim.sub',c::text,true);
 if (select count(*) from public.pilot_events where org=o)<>4 then raise exception 'assignment visibility'; end if;
 perform public.pilot_step(o,j,4,'pickup','{"proof":"scan01"}');
 perform pg_temp.reject_step(o,j,5,'incident','{"proof":"scan02","extra":true}','unexpected fields');
 perform public.pilot_step(o,j,5,'incident','{"proof":"scan02"}');
 perform public.pilot_step(o,j,5,'incident','{"proof":"scan02"}');
 perform pg_temp.reject_step(o,j,6,'deliver','{"proof":"scan03"}','transition denied');
 perform pg_temp.reject_step(o,j,6,'return','{"proof":"scan03"}','transition denied');
 perform pg_temp.reject_step(o,j,6,'resume','{}','transition denied');
 perform set_config('request.jwt.claim.sub',f::text,true);
 perform pg_temp.reject_step(o,j,6,'settle','{}','transition denied');
 perform set_config('request.jwt.claim.sub',d::text,true);
 perform pg_temp.reject_step(o,k,3,'assign',jsonb_build_object('driver',c),'courier busy');
 perform public.pilot_step(o,j,6,'resume');
 perform set_config('request.jwt.claim.sub',c::text,true);
 perform pg_temp.reject_step(o,j,7,'deliver','{"proof":"scan01"}','distinct proof required');
 perform public.pilot_step(o,j,7,'incident','{"proof":"scan03"}');
 perform set_config('request.jwt.claim.sub',d::text,true);
 perform public.pilot_step(o,j,8,'authorize_return');
 if exists(select from public.pilot_available_couriers(o) where driver=c) then raise exception 'early release'; end if;
 perform set_config('request.jwt.claim.sub',other::text,true);
 perform pg_temp.reject_step(o,j,9,'return','{"proof":"scan04"}','assigned courier and evidence required');
 perform set_config('request.jwt.claim.sub',c::text,true);
 perform public.pilot_step(o,j,9,'return','{"proof":"scan04"}');
 if exists(select from public.pilot_events where org=o) then raise exception 'closed assignment visible'; end if;
 perform set_config('request.jwt.claim.sub',f::text,true);
 perform pg_temp.reject_step(o,j,10,'settle','{}','transition denied');
 perform set_config('request.jwt.claim.sub',d::text,true);
 if (select count(*) from public.pilot_available_couriers(o))<>2 then raise exception 'reservation stuck'; end if;
 perform public.pilot_step(o,j,10,'retry');
 perform public.pilot_step(o,j,11,'assign',jsonb_build_object('driver',other));
 perform set_config('request.jwt.claim.sub',c::text,true);
 if exists(select from public.pilot_events where org=o) then raise exception 'old courier retained access'; end if;
 perform set_config('request.jwt.claim.sub',other::text,true);
 perform public.pilot_step(o,j,12,'pickup','{"proof":"scan05"}');
 perform public.pilot_step(o,j,13,'deliver','{"proof":"scan06"}');
 perform set_config('request.jwt.claim.sub',f::text,true);
 perform public.pilot_step(o,j,14,'settle');
 perform public.pilot_step(o,j,14,'settle');
 if (select count(*) from public.pilot_events where job=j)<>15 or
  not exists(select from public.pilot_journal where job=j and debit=1237 and courier=865 and operator_share=222 and platform=150)
 then raise exception 'recovery settlement mismatch'; end if;
 reset role;
end $$;
select 'passed' as custody;
rollback;
