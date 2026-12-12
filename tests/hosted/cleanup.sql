begin;
delete from public.organizations where id in (select id from rg_cert.org);
delete from auth.users u using rg_cert.fixture f where u.id=f.uid and u.email=f.email;
drop table rg_cert.fixture,rg_cert.org;
drop schema rg_cert;
commit;
