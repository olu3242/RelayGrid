-- Platform bootstrap on a database WITHOUT the demo seed (as hosted): one-time, connection owner only, verified owner only.
\ir _helpers.sql
create function t.boot(email text, zips text[] default array['78205','78209',' 78205'], reason text default 'first staging bootstrap') returns jsonb language sql as
  $$ select app_private.bootstrap_platform(email, 'RelayGrid HQ', 'San Antonio Central', zips, reason) $$;
select t.ok((select count(*) = 0 from public.organizations) and (select count(*) = 0 from public.territories), 'bootstrap: migrations alone leave no HQ and no territory');
-- the columns the hosted identity provider has and the local stand-in lacks
alter table auth.users add column email_confirmed_at timestamptz, add column deleted_at timestamptz, add column banned_until timestamptz;
insert into auth.users (id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000b001','Owner@Example.test', now());
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000b002','unverified@example.test');
insert into auth.users (id, email, email_confirmed_at, banned_until) values ('00000000-0000-0000-0000-00000000b003','banned@example.test', now(), now() + interval '1 day');
insert into auth.users (id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000b004','suspended@example.test', now());
update public.profiles set account_status = 'suspended' where id = '00000000-0000-0000-0000-00000000b004';

select t.ok(not has_function_privilege(r, 'app_private.bootstrap_platform(text,text,text,text[],text)', 'execute'), 'bootstrap: ' || r || ' cannot execute it')
  from unnest(array['anon','authenticated','service_role']) r;
select t.throws($$select t.boot('nobody@example.test')$$, 'sign up first', 'bootstrap: refuses an unknown email');
select t.throws($$select t.boot('unverified@example.test')$$, 'not verified their email', 'bootstrap: refuses an unverified email');
select t.throws($$select t.boot('banned@example.test')$$, 'deleted or banned', 'bootstrap: refuses a banned account');
select t.throws($$select t.boot('suspended@example.test')$$, 'not active', 'bootstrap: refuses a suspended account');
select t.throws($$select t.boot('owner@example.test', array['7820'])$$, 'five-digit postal code', 'bootstrap: refuses a malformed postal code');
select t.throws($$select t.boot('owner@example.test', array[]::text[])$$, 'five-digit postal code', 'bootstrap: refuses an empty service area');
select t.throws($$select t.boot('owner@example.test', array['78205'], 'short')$$, 'reason', 'bootstrap: requires a reason');
select t.ok((select count(*) = 0 from public.organizations), 'bootstrap: refused attempts leave nothing behind');

select t.ok((t.boot(' OWNER@example.test ') ->> 'postal_codes')::int = 2, 'bootstrap: succeeds, duplicate postal codes collapsed');
select t.ok((select count(*) = 1 from public.organizations o join public.organization_memberships m on m.organization_id = o.id
  where o.kind = 'platform' and o.verification_status = 'verified' and m.role = 'owner' and m.user_id = '00000000-0000-0000-0000-00000000b001'), 'bootstrap: one HQ with the named owner');
select t.ok((select count(*) = 1 from public.territories x join public.organizations o on o.id = x.operator_organization_id where x.status = 'pilot' and o.kind = 'platform')
  and (select array_agg(postal_code order by postal_code) = array['78205','78209'] from public.territory_service_areas), 'bootstrap: the first territory and its service area');
select t.ok((select count(*) = 1 from public.audit_events where action = 'platform.bootstrapped' and after_data ->> 'reason' = 'first staging bootstrap'
  and after_data::text not ilike '%example.test%'), 'bootstrap: audited with the reason, without the email');
select t.throws($$select t.boot('owner@example.test')$$, 'already bootstrapped', 'bootstrap: runs once only');
select t.ok(app_private.setting('enforce_mfa_for_privileged') = 'true'::jsonb and app_private.setting('allow_synthetic_verification') = 'false'::jsonb
  and app_private.setting('payments_mode') = '"simulation"'::jsonb and app_private.setting('dispatch_mode') = '"simulation"'::jsonb, 'bootstrap: safety settings keep their hosted defaults');
-- the owner can use HQ, but privileged actions still need MFA
select t.as_claims('00000000-0000-0000-0000-00000000b001', '{"aal":"aal1"}');
select t.throws($$select public.create_partner_organization('First Merchant', 'merchant', 'merchant@example.test')$$, 'aal2', 'bootstrap: the owner still needs MFA');
select t.as_claims('00000000-0000-0000-0000-00000000b001', '{"aal":"aal2"}');
select t.ok(public.create_partner_organization('First Merchant', 'merchant', 'merchant@example.test') ? 'organization_id', 'bootstrap: with MFA the owner onboards the first merchant');
