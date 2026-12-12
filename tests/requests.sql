begin;
do $$
declare
 o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); c uuid:=gen_random_uuid();
 m uuid:=gen_random_uuid(); t uuid:=gen_random_uuid(); j uuid:=gen_random_uuid(); x uuid;
begin
 insert into auth.users(id) values(d),(c),(m);
 insert into public.organizations(id,name,kind) values(o,'Test','platform');
 insert into public.organization_memberships(organization_id,user_id,role) values(o,d,'dispatcher'),(o,c,'customer'),(o,m,'merchant');
 insert into public.territories(id,name,status,operator_organization_id) values(t,'Test','pilot',o);
 set local role authenticated;
 foreach x in array array[c,m] loop
  perform set_config('request.jwt.claim.sub',x::text,true);
  if public.pilot_my_orders(o)->'orders'<>'[]'::jsonb then raise exception 'leak'; end if;
  if x=m then
   begin
    perform public.pilot_step(o,j,2,'confirm');
    raise exception 'foreign confirmation';
   exception when raise_exception then if sqlerrm<>'access denied' then raise; end if; end;
  end if;
  j:=gen_random_uuid();
  perform public.pilot_step(o,j,0,'create',jsonb_build_object('territory',t,'from','SAT-1','to','SAT-2'));
  perform set_config('request.jwt.claim.sub',d::text,true);
  perform public.pilot_step(o,j,1,'quote','{"cents":1237}');
  begin
   perform public.pilot_step(o,j,2,'confirm');
   raise exception 'self confirmation';
  exception when raise_exception then if sqlerrm<>'requester confirmation required' then raise; end if; end;
  perform set_config('request.jwt.claim.sub',x::text,true);
  if public.pilot_my_orders(o)#>>'{orders,0,cents}' is distinct from '1237' or exists(select from public.pilot_events where org=o)
   then raise exception 'projection'; end if;
  if x=m then perform public.pilot_step(o,j,2,'confirm'); end if;
 end loop;
 reset role;
end $$;
select 'passed' as requests;
rollback;
