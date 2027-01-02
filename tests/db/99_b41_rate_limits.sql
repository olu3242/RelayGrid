-- B41 rate limits: server-only, hashed subjects, atomic fixed windows, audited policy changes.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
create temp table h as select encode(sha256('client-a'::bytea), 'hex') a, encode(sha256('client-b'::bytea), 'hex') b; grant all on h to public;

select t.as_service(null);
select t.ok((select count(*) = 12 from app_private.rate_limit_policies), 'B41: twelve scopes have limits (B91 added recipient notes, B121 the merchant connection, then report keys)');
select t.ok((public.rate_limit_hit('interest_ip', (select a from h)) ->> 'remaining')::int = 4, 'B41: first hit allowed, 4 remaining of 5');
select public.rate_limit_hit('interest_ip', (select a from h)) from generate_series(1, 4);
select t.ok(not (public.rate_limit_hit('interest_ip', (select a from h)) ->> 'allowed')::boolean, 'B41: the 6th hit in the window is refused');
select t.ok((select (r ->> 'retry_after_seconds')::int between 1 and 3600 from (select public.rate_limit_hit('interest_ip', (select a from h)) r) x), 'B41: a refusal says when to retry');
select t.ok((public.rate_limit_hit('interest_ip', (select b from h)) ->> 'allowed')::boolean, 'B41: another client is unaffected');
select t.ok((public.rate_limit_hit('coverage_ip', (select a from h)) ->> 'allowed')::boolean, 'B41: scopes are independent');
select t.ok((select hits = 7 from app_private.rate_limit_buckets where scope = 'interest_ip' and subject = (select a from h)), 'B41: one row per subject and window counts every hit');
select t.throws($$select public.rate_limit_hit('interest_ip', '203.0.113.9')$$, 'SHA-256', 'B41: raw addresses are refused (only hashes are stored)');
select t.throws($$select public.rate_limit_hit('nope', repeat('a', 64))$$, 'unknown rate limit scope', 'B41: unknown scope refused');

select t.as_user(null);
select t.throws(format($$select public.rate_limit_hit('interest_ip', %L)$$, (select a from h)), 'permission denied', 'B41: anonymous clients cannot touch counters');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select public.rate_limit_hit('interest_ip', %L)$$, (select a from h)), 'permission denied', 'B41: signed-in clients cannot touch counters');
select t.ok((select count(*) = 0 from public.rate_limit_policies()), 'B41: merchants cannot read the policies');
select t.throws($$select public.set_rate_limit('interest_ip', 50, 3600, 'merchant wants more')$$, 'owner/admin only', 'B41: merchants cannot change limits');

select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select count(*) = 12 from public.rate_limit_policies()), 'B41: HQ reads the policies');
select t.throws($$select public.set_rate_limit('interest_ip', 0, 3600, 'turn it off entirely')$$, 'max_hits', 'B41: a limit cannot be disabled by setting zero');
select public.set_rate_limit('interest_ip', 10, 3600, 'pilot launch week: more inbound');
select t.as_service(null);
select t.ok((select max_hits = 10 from app_private.rate_limit_policies where scope = 'interest_ip'), 'B41: HQ can change a limit');
select t.ok((select count(*) = 1 from public.audit_events where action = 'rate_limit.changed' and entity_id = 'interest_ip'), 'B41: limit changes are audited');
