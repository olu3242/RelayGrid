-- RLS + invariant tests for 001/002. Runs as superuser; switches role per assertion.
\set ON_ERROR_STOP on
create schema t;
create function t.ok(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL: %', label; end if;
  raise notice 'ok - %', label;
end $$;
grant usage on schema t to public; grant execute on function t.ok(boolean,text) to public;

create function t.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(u::text,''), false);
  execute 'set role ' || case when u is null then 'anon' else 'authenticated' end;
end $$;

-- fixtures (superuser)
insert into auth.users values
 ('00000000-0000-0000-0000-0000000000a1','alice@a.test'),   -- owner org A
 ('00000000-0000-0000-0000-0000000000a2','adam@a.test'),    -- dispatcher org A
 ('00000000-0000-0000-0000-0000000000b1','bob@b.test'),     -- owner org B
 ('00000000-0000-0000-0000-0000000000c1','carl@none.test'); -- no membership
insert into public.organizations (id,name,kind) values
 ('10000000-0000-0000-0000-00000000000a','Merchant A','merchant'),
 ('10000000-0000-0000-0000-00000000000b','Fleet B','fleet');
insert into public.organization_memberships values
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','owner'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','dispatcher'),
 ('10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-0000000000b1','owner');
insert into public.territories (id,name,operator_organization_id,status) values
 ('20000000-0000-0000-0000-00000000000b','SA Downtown','10000000-0000-0000-0000-00000000000b','pilot'),
 ('20000000-0000-0000-0000-0000000000ff','SA North (unassigned)',null,'draft');
insert into public.delivery_orders (id,organization_id,requested_by,pickup_address,dropoff_address) values
 ('30000000-0000-0000-0000-00000000000a','10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','1 A St','2 A St'),
 ('30000000-0000-0000-0000-00000000000b','10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-0000000000b1','1 B St','2 B St');

-- identity
select t.ok((select count(*) from public.profiles)=4, 'profiles auto-created for every auth user');

-- anon: nothing
select t.as_user(null);
do $$ begin
  perform 1 from public.organizations; raise exception 'FAIL: anon read organizations';
exception when insufficient_privilege then raise notice 'ok - anon denied organizations'; end $$;
do $$ begin
  perform 1 from public.delivery_orders; raise exception 'FAIL: anon read delivery_orders';
exception when insufficient_privilege then raise notice 'ok - anon denied delivery_orders'; end $$;
reset role;

-- alice (owner A)
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select array_agg(name) from public.organizations)=array['Merchant A'], 'owner sees only own org');
select t.ok((select count(*) from public.organization_memberships)=2, 'owner sees all memberships in own org');
select t.ok((select count(*) from public.delivery_orders)=1, 'owner sees only own org orders');
select t.ok((select count(*) from public.territories)=0, 'merchant sees no operator territories');
select t.ok((select count(*) from public.audit_events)=2, 'owner sees own org membership audit trail');
select t.ok((select count(*) from public.profiles)=1, 'user sees only own profile');
update public.profiles set display_name='Alice' where id='00000000-0000-0000-0000-0000000000b1';
select t.ok(not exists(select 1 from public.profiles where display_name='Alice'), 'cannot update another profile (no rows visible)');
update public.profiles set display_name='Alice' where id='00000000-0000-0000-0000-0000000000a1';
select t.ok((select display_name from public.profiles)='Alice', 'can update own display_name');
do $$ begin
  insert into public.delivery_orders (organization_id,requested_by,pickup_address,dropoff_address)
  values ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','x','y');
  raise exception 'FAIL: client insert into delivery_orders';
exception when insufficient_privilege then raise notice 'ok - client cannot write delivery_orders'; end $$;
do $$ begin
  insert into public.organization_memberships values ('10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-0000000000a1','owner');
  raise exception 'FAIL: client self-joined org';
exception when insufficient_privilege then raise notice 'ok - client cannot self-grant membership'; end $$;
do $$ begin
  update public.profiles set id='00000000-0000-0000-0000-0000000000c1';
  raise exception 'FAIL: profile id writable';
exception when insufficient_privilege then raise notice 'ok - profile id column not writable'; end $$;
reset role;

-- adam (dispatcher A): no admin-only data
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.ok((select count(*) from public.organization_memberships)=1, 'non-admin sees only own membership');
select t.ok((select count(*) from public.audit_events)=0, 'non-admin cannot read audit trail');
select t.ok((select count(*) from public.delivery_orders)=1, 'dispatcher sees own org orders');
reset role;

-- bob (owner B, territory operator)
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select array_agg(name) from public.territories)=array['SA Downtown'], 'operator sees only its territories');
select t.ok((select array_agg(pickup_address) from public.delivery_orders)=array['1 B St'], 'cross-tenant orders hidden');
reset role;

-- carl (no membership)
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok((select count(*) from public.organizations)+(select count(*) from public.delivery_orders)
           +(select count(*) from public.organization_memberships)+(select count(*) from public.territories)=0,
           'user without membership sees nothing');
reset role;

-- invariants (superuser / service path)
do $$ begin
  delete from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000a1';
  raise exception 'FAIL: removed last owner';
exception when check_violation then raise notice 'ok - last owner cannot be removed'; end $$;
do $$ begin
  update public.organization_memberships set role='admin' where user_id='00000000-0000-0000-0000-0000000000b1';
  raise exception 'FAIL: demoted last owner';
exception when check_violation then raise notice 'ok - last owner cannot be demoted'; end $$;
update public.organization_memberships set role='owner' where user_id='00000000-0000-0000-0000-0000000000a2';
update public.organization_memberships set role='admin' where user_id='00000000-0000-0000-0000-0000000000a1';
select t.ok(true, 'owner can be demoted once another owner exists');
do $$ begin
  update public.audit_events set action='tampered';
  raise exception 'FAIL: audit row mutated';
exception when insufficient_privilege then raise notice 'ok - audit_events is append-only'; end $$;
select t.ok((select count(*) from public.audit_events where action='membership.update')=2, 'membership updates audited');

update public.delivery_orders set updated_at='2000-01-01', status='quoted' where id='30000000-0000-0000-0000-00000000000a';
select t.ok((select updated_at > now() - interval '1 minute' from public.delivery_orders where id='30000000-0000-0000-0000-00000000000a'),
            'updated_at maintained by trigger');

delete from public.delivery_orders where organization_id='10000000-0000-0000-0000-00000000000b';
update public.territories set operator_organization_id=null where operator_organization_id='10000000-0000-0000-0000-00000000000b';
delete from public.organizations where id='10000000-0000-0000-0000-00000000000b';
select t.ok((select count(*) from public.audit_events where action='membership.delete'
             and organization_id='10000000-0000-0000-0000-00000000000b')=1,
            'org deletion cascades memberships past last-owner guard and keeps audit');

-- policy hygiene: every public table has RLS on and anon has no grants
select t.ok(not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
                       where n.nspname='public' and c.relkind='r' and not c.relrowsecurity), 'RLS enabled on all public tables');
select t.ok(not exists(select 1 from information_schema.role_table_grants
                       where table_schema='public' and grantee='anon'), 'anon has no table grants');
\echo ALL TESTS PASSED
