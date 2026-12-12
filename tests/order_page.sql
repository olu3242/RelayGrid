begin;
do $$
declare
 o uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); c uuid:=gen_random_uuid();
 f uuid:=gen_random_uuid(); t uuid:=gen_random_uuid(); j uuid:=gen_random_uuid();
 x uuid; p jsonb; item jsonb; last_item jsonb; visited uuid[]:='{}';
 stamp timestamptz:='2026-01-01 12:00:00.123456+00'; n int:=0;
begin
 insert into auth.users(id) values(d),(c),(f);
 insert into public.organizations(id,name,kind) values(o,'Page fixtures','platform');
 insert into public.organization_memberships(organization_id,user_id,role)
  values(o,d,'dispatcher'),(o,c,'courier'),(o,f,'finance');
 insert into public.territories(id,name,status,operator_organization_id) values(t,'Pilot','pilot',o);
 -- Bulk fixtures test reads beyond the default REST cap, all with identical timestamps.
 insert into public.pilot_events(org,job,seq,actor,action,state,payload,recorded_at)
 select o,md5(i::text)::uuid,1,d,'create','draft',
  jsonb_build_object('from','SAT-1','to','SAT-2','territory',t),stamp
 from generate_series(1,1001) i;
 perform set_config('request.jwt.claim.sub',d::text,true);
 set local role authenticated;
 begin
  perform public.pilot_order_page(o,stamp);
  raise exception 'partial cursor accepted';
 exception when invalid_parameter_value then null; end;
 begin
  perform public.pilot_order_page(o,page_size=>51);
  raise exception 'oversized page accepted';
 exception when invalid_parameter_value then null; end;
 begin
  perform public.pilot_order_page(o,wanted_state=>'unknown');
  raise exception 'unknown filter accepted';
 exception when invalid_parameter_value then null; end;

 loop
  p:=public.pilot_order_page(o,(last_item->>'created_at')::timestamptz,(last_item->>'job')::uuid,null,50);
  n:=n+1;
  if n>21 or jsonb_array_length(p->'orders')<>(case when n<21 then 50 else 1 end)
   then raise exception 'page size or loop error'; end if;
  for item in select * from jsonb_array_elements(p->'orders') loop
   x:=(item->>'job')::uuid;
   if x=any(visited) or x>=(last_item->>'job')::uuid or (item->>'created_at')::timestamptz<>stamp
    then raise exception 'cursor error'; end if;
   visited:=array_append(visited,x);
   last_item:=item;
  end loop;
  if n=1 then
   perform public.pilot_step(o,j,0,'create',jsonb_build_object('territory',t,'from','SAT-2','to','SAT-9'));
   perform public.pilot_step(o,visited[1],1,'quote','{"cents":200}');
  end if;
  exit when not (p->>'has_more')::boolean;
 end loop;
 if cardinality(visited)<>1001 then raise exception 'lost orders'; end if;
 -- Continue the oldest order through real commands, with a long event history.
 perform public.pilot_step(o,x,1,'quote','{"cents":1001}');
 perform public.pilot_step(o,x,2,'confirm');
 perform public.pilot_step(o,x,3,'assign',jsonb_build_object('driver',c));
 perform set_config('request.jwt.claim.sub',c::text,true);
 p:=public.pilot_order_page(o);
 if jsonb_array_length(p->'orders')<>1 or (p#>>'{orders,0,driver}')::uuid is distinct from c
   then raise exception 'courier visibility'; end if;
 perform public.pilot_step(o,x,4,'pickup','{"proof":"scanned"}');
 for i in 0..4 loop
  perform public.pilot_step(o,x,5+i*2,'incident',jsonb_build_object('proof','report'||i));
  perform set_config('request.jwt.claim.sub',d::text,true);
  perform public.pilot_step(o,x,6+i*2,'resume');
  perform set_config('request.jwt.claim.sub',c::text,true);
 end loop;
 perform public.pilot_step(o,x,15,'deliver','{"proof":"signed"}');
 if public.pilot_order_page(o)->'orders'<>'[]'::jsonb then raise exception 'closed job leak'; end if;
 perform set_config('request.jwt.claim.sub',f::text,true);
 p:=public.pilot_order_page(o,wanted_state=>'delivered');
 item:=p#>'{orders,0}';
 if (item->>'job')::uuid is distinct from x or (item->>'seq')::int<>16
  or (item->>'cents')::int<>1001 or jsonb_array_length(item->'actions')<>12
  or item#>>'{actions,-1}'<>'deliver' then raise exception 'bad card'; end if;
 perform public.pilot_step(o,x,16,'settle');
 perform public.pilot_step(o,x,16,'settle');
 p:=public.pilot_order_page(o,wanted_state=>'settled');
 if p#>>'{orders,0,journal,debit}' is distinct from '1001'
   or p#>>'{orders,0,journal,platform}' is distinct from '121' then raise exception 'journal incomplete'; end if;
 perform set_config('request.jwt.claim.sub',d::text,true);
 p:=public.pilot_order_page(o,wanted_state=>'settled');
 if p#>'{orders,0,journal}' is distinct from 'null'::jsonb then raise exception 'finance leak'; end if;
 perform set_config('request.jwt.claim.sub',gen_random_uuid()::text,true);
 if public.pilot_order_page(o) <> '{"orders":[],"has_more":false}'::jsonb then raise exception 'tenant leak'; end if;
 reset role;
end $$;
select 'passed' as order_page;
rollback;
