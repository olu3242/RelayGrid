begin;
do $$
declare
 o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); c uuid:=gen_random_uuid();
 f uuid:=gen_random_uuid(); k uuid:=gen_random_uuid(); j uuid:=gen_random_uuid(); t uuid:=gen_random_uuid();
begin
 insert into auth.users(id) values(d),(c),(f);
 insert into public.organizations(id,name,kind) values(o,'Test','platform');
 insert into public.organization_memberships(organization_id,user_id,role) values(o,d,'dispatcher'),(o,c,'courier'),(o,f,'finance');
 insert into public.territories(id,name,status,operator_organization_id) values(t,'Test','pilot',o);
 perform set_config('request.jwt.claim.sub',d::text,true);
 set local role authenticated;
 perform public.pilot_step(o,j,0,'create',jsonb_build_object('territory',t,'from','SAT-1','to','SAT-2'));
 perform public.pilot_step(o,j,1,'quote','{"cents":1001}');
 begin
  perform public.pilot_step(o,j,2,'settle');
  raise exception 'unexpected release';
 exception when raise_exception then if sqlerrm<>'transition denied' then raise; end if; end;
 perform public.pilot_step(o,j,2,'confirm');
 perform public.pilot_step(o,j,3,'assign',jsonb_build_object('driver',c));
 perform public.pilot_step(o,k,0,'create',jsonb_build_object('territory',t,'from','SAT-1','to','SAT-2'));
 perform public.pilot_step(o,k,1,'quote','{"cents":999}');
 perform public.pilot_step(o,k,2,'confirm');
 begin
  perform public.pilot_step(o,k,3,'assign',jsonb_build_object('driver',c));
  raise exception 'double booked';
 exception when raise_exception then if sqlerrm<>'courier busy' then raise; end if; end;
 perform set_config('request.jwt.claim.sub',c::text,true);
 perform public.pilot_step(o,j,4,'fail','{"proof":"absent"}');
 perform set_config('request.jwt.claim.sub',d::text,true);
 perform public.pilot_step(o,j,5,'retry');
 perform public.pilot_step(o,j,6,'assign',jsonb_build_object('driver',c));
 perform set_config('request.jwt.claim.sub',c::text,true);
 begin
  perform public.pilot_step(o,j,7,'pickup');
  raise exception 'unexpected pickup';
 exception when raise_exception then if sqlerrm<>'assigned courier and evidence required' then raise; end if; end;
 perform public.pilot_step(o,j,7,'pickup','{"proof":"scan01"}');
 perform public.pilot_step(o,j,8,'deliver','{"proof":"scan02"}');
 perform set_config('request.jwt.claim.sub',f::text,true);
 perform public.pilot_step(o,j,9,'settle');
 perform public.pilot_step(o,j,9,'settle');
 if (select count(*) from public.pilot_events where job=j)<>10 or
   not exists(select from public.pilot_journal where job=j and debit=1001 and courier=700 and operator_share=180 and platform=121)
 then raise exception 'journal mismatch'; end if;
 perform set_config('request.jwt.claim.sub',gen_random_uuid()::text,true);
 if exists(select from public.pilot_events where job=j) then raise exception 'tenant leak'; end if;
 reset role;
end $$;
select 'passed' as pilot;
rollback;
