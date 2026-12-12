begin;
delete from public.pilot_journal where org in (select id from rg_cert.org);
delete from public.pilot_events where org in (select id from rg_cert.org);
delete from public.territories where operator_organization_id in (select id from rg_cert.org);
delete from public.organizations where id in (select id from rg_cert.org);
delete from auth.users u using rg_cert.fixture f where u.id=f.uid and u.email=f.email;
drop table rg_cert.fixture,rg_cert.org;
drop schema rg_cert;
commit;
