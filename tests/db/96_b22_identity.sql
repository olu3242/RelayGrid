-- B22 identity lifecycle: session gate, append-only identity history.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'true' where key = 'enforce_mfa_for_privileged';

select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((public.session_gate()->>'allowed')::boolean and not (public.session_gate()->>'mfa_required')::boolean, 'B22: active merchant may hold a session, no MFA required');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((public.session_gate()->>'mfa_required')::boolean, 'B22: platform dispatcher session requires MFA when enforcement is on');
select t.as_service(null);
select t.throws($$select public.session_gate()$$, 'session required', 'B22: session gate needs an identity');

update public.profiles set account_status = 'suspended', suspended_reason = 'db test' where id = '00000000-0000-0000-0000-0000000000c1';
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok(public.session_gate() = '{"allowed": false, "reason": "account suspended"}'::jsonb, 'B22: suspended account is refused a session');
select t.as_user('00000000-0000-0000-0000-0000000000ff');
select t.ok(public.session_gate()->>'reason' = 'no profile', 'B22: identity without a profile is refused');

select t.as_service(null);
select t.ok(public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'sign_in', 'supabase', 'aal1') > 0, 'B22: server records identity events');
select public.record_identity_event('00000000-0000-0000-0000-0000000000a1', 'mfa_failed', 'supabase', 'aal1', '{"factor_id":"f1"}');
select t.throws($$select public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'sign_in', 'supabase', 'aal1', '{"password":"x"}')$$,
  'must not contain credentials', 'B22: credentials never stored in identity history');
select t.throws($$select public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'hacked', 'supabase')$$, '23514', 'B22: unknown identity events rejected');
select t.throws($$update public.identity_events set event = 'sign_out'$$, 'append-only', 'B22: identity history is append-only');
select t.throws($$delete from public.identity_events$$, 'append-only', 'B22: identity history cannot be deleted');

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'sign_in', 'supabase')$$, '42501', 'B22: users cannot write identity history');
select t.ok((select count(*) = 1 from public.identity_events), 'B22: users read only their own identity history');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select count(*) = 2 from public.identity_events), 'B22: platform owner can audit identity history');
