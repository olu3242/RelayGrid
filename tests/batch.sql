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
 declare items jsonb:=jsonb_build_array(
 jsonb_build_object('ticket','00000000-0000-4000-8000-000000000001','territory',t,'from','SAT-1','to','SAT-2'),
 jsonb_build_object('ticket','00000000-0000-4000-8000-000000000002','territory',t,'from','SAT-1','to','SAT-3'));
 begin
 perform set_config('request.jwt.claim.sub',c::text,true);
 begin
  perform public.pilot_batch(o,items);
  raise exception 'unauthorized';
 exception when raise_exception then if sqlerrm<>'merchant required' then raise; end if; end;
 perform set_config('request.jwt.claim.sub',m::text,true);
 begin
  perform public.pilot_batch(o,jsonb_set(items,'{1,to}','"SAT-1"'));
  raise exception 'invalid lane accepted';
 exception when raise_exception then if sqlerrm<>'invalid pilot lane' then raise; end if; end;
 if public.pilot_my_orders(o)->'orders'<>'[]'::jsonb then raise exception 'partial commit'; end if;
 perform public.pilot_batch(o,items);
 perform public.pilot_batch(o,items);
 if jsonb_array_length(public.pilot_my_orders(o)->'orders')<>2 then raise exception 'replay'; end if;
 end;
 reset role;
end $$;
select 'passed' batch;
rollback;
