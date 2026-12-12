-- Replace PUBLISHABLE_KEY from pilot/app.js. Never return response bodies or tokens.
begin;
create extension if not exists http with schema extensions;
create temporary table results(persona text,login int,membership boolean,roster boolean,logout int);
do $$
declare
 f record; base text:='https://npyzastyanbwxptoutek.supabase.co';
 headers extensions.http_header[]:=array[extensions.http_header('apikey','PUBLISHABLE_KEY')];
 h extensions.http_header[]; resp extensions.http_response; ok boolean; eligible boolean;
 org_id uuid:=(select id from rg_cert.org);
begin
 for f in select * from rg_cert.fixture loop
  resp:=extensions.http(('POST',base||'/auth/v1/token?grant_type=password',headers,
    'application/json',jsonb_build_object('email',f.email,'password',f.pass)::text)::extensions.http_request);
  if resp.status<>200 or (resp.content::jsonb#>>'{user,id}')::uuid is distinct from f.uid then
   insert into results values(f.role,resp.status,false,false,null);
   continue;
  end if;
  h:=headers||extensions.http_header('Authorization','Bearer '||(resp.content::jsonb->>'access_token'));
  resp:=extensions.http(('GET',base||'/rest/v1/organization_memberships?select=role,organization_id',h,null,null)::extensions.http_request);
  ok:=resp.status=200 and resp.content::jsonb=case when f.role='outsider' then '[]'::jsonb
    else jsonb_build_array(jsonb_build_object('role',f.role,'organization_id',org_id)) end;
  resp:=extensions.http(('POST',base||'/rest/v1/rpc/pilot_available_couriers',h,'application/json',
     jsonb_build_object('tenant',org_id)::text)::extensions.http_request);
  eligible:=resp.status=200 and resp.content::jsonb=case when f.role in ('dispatcher','owner') then
    jsonb_build_array(jsonb_build_object('driver',(select uid from rg_cert.fixture where role='courier'))) else '[]'::jsonb end;
  resp:=extensions.http(('POST',base||'/auth/v1/logout?scope=local',h,'application/json','{}')::extensions.http_request);
  insert into results values(f.role,200,ok,eligible,resp.status);
 end loop;
end $$;
select * from results;
rollback;
