-- Run after setup. HTTP commits independently. Always execute cleanup.sql.
begin;
create extension if not exists http with schema extensions;
create temporary table evidence(step text,status int,verified boolean);
do $$
declare
 base text:='https://npyzastyanbwxptoutek.supabase.co';
 headers extensions.http_header[]:=array[extensions.http_header('apikey','PUBLISHABLE_KEY')];
 h extensions.http_header[];
 resp extensions.http_response;
 tenant uuid:=(select id from rg_cert.org);
 territory uuid:=(select id from public.territories where operator_organization_id=tenant);
 driver uuid:=(select uid from rg_cert.fixture where role='courier');
 ticket uuid:=gen_random_uuid();
 buyer text; f record; s record; tokens jsonb:='{}'; rowdata jsonb;
begin
 for f in select * from rg_cert.fixture loop
  resp:=extensions.http(('POST',base||'/auth/v1/token?grant_type=password',headers,
    'application/json',jsonb_build_object('email',f.email,'password',f.pass)::text)::extensions.http_request);
  insert into evidence values(f.role,resp.status,resp.status=200 and (resp.content::jsonb#>>'{user,id}')::uuid=f.uid);
  if resp.status<>200 then return; end if;
  tokens:=tokens||jsonb_build_object(f.role,resp.content::jsonb->>'access_token');
 end loop;
 foreach buyer in array array['customer','merchant'] loop
 ticket:=gen_random_uuid();
 for s in select * from (values
 (buyer,0,'create',jsonb_build_object('territory',territory,'from','SAT-1','to','SAT-9'),'draft'),
 ('dispatcher',1,'quote','{"cents":1237}'::jsonb,'quoted'),
 (buyer,2,'confirm','{}','confirmed'),
 ('dispatcher',3,'assign',jsonb_build_object('driver',driver),'assigned'),
 ('courier',4,'pickup','{"proof":"scan01"}','picked_up'),
 ('courier',5,'deliver','{"proof":"scan02"}','delivered'),
 ('outsider',6,'settle','{}','denied'),
 ('finance',6,'settle','{}','settled'),
 ('finance',6,'settle','{}','settled')
 ) v(persona,rev,cmd,args,expected) loop
  h:=headers||extensions.http_header('Authorization','Bearer '||(tokens->>s.persona));
  resp:=extensions.http(('POST',base||'/rest/v1/rpc/pilot_step',h,'application/json',
   jsonb_build_object('tenant',tenant,'ticket',ticket,'revision',s.rev,'command',s.cmd,'details',s.args)::text)::extensions.http_request);
  insert into evidence values(s.cmd,resp.status,case when s.expected='denied' then resp.status=400 and resp.content::jsonb->>'message'='access denied'
   else resp.status=200 and resp.content::jsonb=to_jsonb(s.expected) end);
 end loop;
 h:=headers||extensions.http_header('Authorization','Bearer '||(tokens->>'finance'));
 resp:=extensions.http(('POST',base||'/rest/v1/rpc/pilot_order_page',h,'application/json',jsonb_build_object('tenant',tenant)::text)::extensions.http_request);
 rowdata:=resp.content::jsonb#>'{orders,0}';
 insert into evidence values('journal',resp.status,rowdata->>'job'=ticket::text and rowdata->>'seq'='7' and
 rowdata->'journal' @> '{"debit":1237,"courier":865,"operator_share":222,"platform":150}'::jsonb);
 h:=headers||extensions.http_header('Authorization','Bearer '||(tokens->>buyer));
 resp:=extensions.http(('POST',base||'/rest/v1/rpc/pilot_my_orders',h,'application/json',jsonb_build_object('tenant',tenant)::text)::extensions.http_request);
 insert into evidence values(buyer,resp.status,jsonb_array_length(resp.content::jsonb->'orders')=1 and resp.content::jsonb#>>'{orders,0,job}'=ticket::text);
 end loop;
 h:=headers||extensions.http_header('Authorization','Bearer '||(tokens->>'owner'));
 resp:=extensions.http(('POST',base||'/rest/v1/rpc/pilot_overview',h,'application/json',jsonb_build_object('tenant',tenant)::text)::extensions.http_request);
 insert into evidence values('hq',resp.status,resp.content::jsonb @> '{"total":2,"settled":2,"volume":2474}'::jsonb);
 for f in select role from rg_cert.fixture loop
  h:=headers||extensions.http_header('Authorization','Bearer '||(tokens->>f.role));
  resp:=extensions.http(('POST',base||'/auth/v1/logout?scope=local',h,'application/json','{}')::extensions.http_request);
  insert into evidence values('logout',resp.status,resp.status=204);
 end loop;
end $$;
select count(*) checks,count(*) filter(where verified) passed,array_agg(step||status) filter(where verified is not true) failures from evidence;
rollback;
