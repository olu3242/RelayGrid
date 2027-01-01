-- B02 closure: concurrency-safe ownership, membership key immutability, HQ access, coverage, grant hygiene.
\ir _helpers.sql
insert into auth.users values
 ('00000000-0000-0000-0000-0000000000f1','hq@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000f2','ops@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000c1','o1@c.test'),
 ('00000000-0000-0000-0000-0000000000c2','o2@c.test'),
 ('00000000-0000-0000-0000-0000000000d1','o1@d.test');
insert into public.organizations (id,name,kind) values
 ('10000000-0000-0000-0000-0000000000f0','RelayGrid HQ','platform'),
 ('10000000-0000-0000-0000-00000000000c','Merchant C','merchant'),
 ('10000000-0000-0000-0000-00000000000d','Merchant D','merchant');
insert into public.organization_memberships values
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f1','owner'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f2','dispatcher'),
 ('10000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-0000000000c1','owner'),
 ('10000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-0000000000c2','owner'),
 ('10000000-0000-0000-0000-00000000000d','00000000-0000-0000-0000-0000000000d1','owner');
insert into public.delivery_orders (organization_id,requested_by,pickup_address,dropoff_address) values
 ('10000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-0000000000c1','1 C St','2 C St');
insert into public.territories (id,name,operator_organization_id,status) values
 ('20000000-0000-0000-0000-000000000001','San Antonio Central','10000000-0000-0000-0000-0000000000f0','pilot'),
 ('20000000-0000-0000-0000-000000000002','San Antonio Draft',null,'draft');
insert into public.territory_service_areas values
 ('20000000-0000-0000-0000-000000000001','78205'),('20000000-0000-0000-0000-000000000001','78204'),
 ('20000000-0000-0000-0000-000000000002','78249');

-- membership keys immutable
select t.throws($$update public.organization_memberships set organization_id='10000000-0000-0000-0000-00000000000d'
  where user_id='00000000-0000-0000-0000-0000000000c2'$$, 'cannot be reassigned', 'membership cannot move between orgs');
select t.throws($$update public.organization_memberships set user_id='00000000-0000-0000-0000-0000000000d1'
  where user_id='00000000-0000-0000-0000-0000000000c2'$$, 'cannot be reassigned', 'membership cannot change user');

-- deferred ownership swap in one transaction (demote first, then promote)
begin;
set constraints all deferred;
update public.organization_memberships set role='admin' where user_id='00000000-0000-0000-0000-0000000000d1';
insert into auth.users values ('00000000-0000-0000-0000-0000000000d2','o2@d.test');
insert into public.organization_memberships values ('10000000-0000-0000-0000-00000000000d','00000000-0000-0000-0000-0000000000d2','owner');
commit;
select t.ok((select count(*) from public.organization_memberships where organization_id='10000000-0000-0000-0000-00000000000d' and role='owner')=1,
            'deferred demote-then-promote succeeds within one transaction');

-- two-session race: each session removes a different owner of org C (READ COMMITTED)
select dblink_connect('s1', format('host=%s port=%s dbname=%s user=postgres',
  split_part(current_setting('unix_socket_directories'),',',1), current_setting('port'), current_database()));
select dblink_connect('s2', format('host=%s port=%s dbname=%s user=postgres',
  split_part(current_setting('unix_socket_directories'),',',1), current_setting('port'), current_database()));
select dblink_exec('s1', 'begin');
select dblink_exec('s1', $$delete from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000c1'$$);
select dblink_exec('s2', 'begin');
select dblink_send_query('s2', $$delete from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000c2'$$);
select pg_sleep(0.3);
select t.ok(dblink_is_busy('s2') = 1, 'race: second owner removal blocks on first');
select dblink_exec('s1', 'commit');
select * from dblink_get_result('s2', false) as r(status text);
select t.ok(dblink_error_message('s2') like '%must retain at least one owner%', 'race (read committed): second removal rejected after first commits');
select * from dblink_get_result('s2', false) as r(status text);
select dblink_exec('s2', 'rollback');
select t.ok((select count(*) from public.organization_memberships where organization_id='10000000-0000-0000-0000-00000000000c' and role='owner')=1,
            'race (read committed): exactly one owner remains');

-- same race under REPEATABLE READ: second session must fail with a serialization error
insert into auth.users values ('00000000-0000-0000-0000-0000000000c3','o3@c.test');
insert into public.organization_memberships values ('10000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-0000000000c3','owner');
select dblink_exec('s1', 'begin isolation level repeatable read');
select dblink_exec('s2', 'begin isolation level repeatable read');
select * from dblink('s2', 'select count(*)::text from public.organization_memberships') as r(c text);
select dblink_exec('s1', $$delete from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000c2'$$);
select dblink_send_query('s2', $$delete from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000c3'$$);
select pg_sleep(0.3);
select dblink_exec('s1', 'commit');
select * from dblink_get_result('s2', false) as r(status text);
select t.ok(dblink_error_message('s2') like '%could not serialize%', 'race (repeatable read): second removal fails with serialization error');
select * from dblink_get_result('s2', false) as r(status text);
select dblink_exec('s2', 'rollback');
select dblink_disconnect('s1'); select dblink_disconnect('s2');
select t.ok((select count(*) from public.organization_memberships where organization_id='10000000-0000-0000-0000-00000000000c' and role='owner')=1,
            'race (repeatable read): exactly one owner remains');

-- HQ access
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.request_hq_access('10000000-0000-0000-0000-00000000000c','support ticket 42 investigation')$$, 'aal2', 'HQ grant requires MFA session');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.ok((select count(*) from public.organizations)=3, 'HQ owner sees organization directory');
select t.ok((select count(*) from public.territories)=2, 'HQ owner sees all territories');
select t.ok((select count(*) from public.delivery_orders)=0, 'HQ sees no tenant orders without a grant');
select t.throws($$select public.request_hq_access('10000000-0000-0000-0000-00000000000c','short')$$, '23514', 'HQ grant requires a substantive reason');
select t.throws($$select public.request_hq_access('10000000-0000-0000-0000-00000000000c','support ticket 42 investigation', 600)$$, '22023', 'HQ grant window capped at 8h');
select public.request_hq_access('10000000-0000-0000-0000-00000000000c','support ticket 42 investigation', 30);
select t.ok((select count(*) from public.delivery_orders)=1, 'HQ grant exposes target org orders');
select t.ok((select count(*) from public.organization_memberships where organization_id='10000000-0000-0000-0000-00000000000d')=0,
            'HQ grant is scoped to one org');
select t.throws($$update public.delivery_orders set status='cancelled'$$, '42501', 'HQ access is read-only');
reset role;
select t.ok((select count(*) from public.audit_events where action='hq_access.granted'
             and organization_id='10000000-0000-0000-0000-00000000000c' and after_data->>'reason' like 'support ticket%')=1,
            'HQ grant audited in target org with reason');
update public.hq_access_grants set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour';
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select count(*) from public.delivery_orders)=0, 'expired HQ grant no longer exposes data');
reset role;

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.request_hq_access('10000000-0000-0000-0000-00000000000c','dispatcher curiosity check')$$, '42501',
                'non-admin platform member cannot request HQ access');
select t.ok((select count(*) from public.territories)=1, 'platform dispatcher sees only operated territories');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.request_hq_access('10000000-0000-0000-0000-00000000000d','tenant trying cross access')$$, '42501',
                'tenant owner cannot request HQ access');
select t.ok((select count(*) from public.hq_access_grants)=0, 'tenant cannot see HQ grants on its org');
reset role;

-- coverage surface
select t.as_user(null);
select t.ok((select serviceable from public.check_service_availability('78205')) and
            (select territory_name from public.check_service_availability('78205'))='San Antonio Central', 'anon: pilot postal code serviceable');
select t.ok(not (select serviceable from public.check_service_availability('78249')), 'anon: draft territory not exposed');
select t.ok(not (select serviceable from public.check_service_availability('10001')), 'anon: unknown postal code not serviceable');
select t.ok((select postal_codes from public.list_service_coverage())=array['78204','78205'], 'coverage lists only pilot/active postal codes');
select t.throws($$select * from public.territory_service_areas$$, '42501', 'anon cannot read raw service areas');
select t.throws($$select * from public.territories$$, '42501', 'anon cannot read territories');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000d2');
select t.ok((select count(*) from public.territory_service_areas)=0, 'tenant cannot read raw service areas');
reset role;

-- grant / definer hygiene (catalog-wide, so later migrations are covered too)
select t.ok(not exists (
  select 1 from information_schema.role_table_grants g
  where g.table_schema='public' and g.grantee in ('anon','authenticated') and g.privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
    and not (g.grantee='authenticated' and g.table_name='profiles' and g.privilege_type='UPDATE')),
  'clients hold no table-wide write privileges');
select t.ok(not exists (
  select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname in ('public','app_private') and p.prosecdef
    and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')
    and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%')),
  'every security definer function pins search_path');
select t.ok(not exists (
  select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and has_function_privilege('anon', p.oid, 'execute')
    and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')
    -- explicit, reviewed public surface (D-017): coverage (B02/B03), interest capture (B16), token tracking + feedback (B17), recipient note with the same token (B91), merchant sign-up (B133, does nothing while its switch is off)
    and p.proname not in ('check_service_availability','list_service_coverage','submit_merchant_interest','get_tracking','submit_delivery_feedback','submit_recipient_note','stop_recipient_updates','signup_open','submit_merchant_application')),
  'anon can execute only the reviewed public functions');
