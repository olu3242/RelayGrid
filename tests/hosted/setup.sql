-- Disposable staging only. Run cleanup.sql even if checks fail.
begin;
create schema rg_cert;
revoke all on schema rg_cert from public,anon,authenticated;
create table rg_cert.fixture as
select gen_random_uuid() as uid,role, gen_random_uuid()::text||'@example.invalid' as email,
 encode(extensions.gen_random_bytes(24),'hex') as pass
from unnest(array['dispatcher','courier','finance','outsider','customer','merchant','owner']) role;
create table rg_cert.org as select gen_random_uuid() id;
insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,
 confirmation_token,recovery_token,email_change_token_new,email_change,email_change_token_current,
 reauthentication_token,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
select '00000000-0000-0000-0000-000000000000',uid,'authenticated','authenticated',email,
 extensions.crypt(pass,extensions.gen_salt('bf')),now(),'','','','','','',
 '{"provider":"email","providers":["email"]}','{}',now(),now() from rg_cert.fixture;
insert into auth.identities(provider_id,user_id,identity_data,provider,created_at,updated_at)
 select uid::text,uid,jsonb_build_object('sub',uid::text,'email',email,'email_verified',true),'email',now(),now()
 from rg_cert.fixture;
insert into public.organizations(id,name,kind) select id,'Synthetic certification','platform' from rg_cert.org;
insert into public.organization_memberships(organization_id,user_id,role)
 select id,uid,role from rg_cert.fixture cross join rg_cert.org where role<>'outsider';
insert into public.territories(name,status,operator_organization_id) select 'Certification','pilot',id from rg_cert.org;
commit;
