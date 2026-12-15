-- B46: retention status reader — owner/admin only, reflects the switch and the R24 gate, never mutates.
\ir _helpers.sql
\ir _fixtures.sql
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((public.evidence_retention_status()) ->> 'enabled' = 'false', 'HQ owner sees the sweep switch off by default');
select t.ok((public.evidence_retention_status()) ? 'candidates' and (public.evidence_retention_status()) ? 'policy_recorded', 'status carries candidates and the R24 gate');
select t.ok(((public.evidence_retention_status()) ->> 'policy_recorded')::boolean
            = exists (select 1 from public.readiness_items where code = 'R24' and status = 'PASS'), 'policy_recorded mirrors R24');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok(public.evidence_retention_status() is null, 'ops dispatcher (not owner/admin) receives null');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok(public.evidence_retention_status() is null, 'merchant owner receives null');
select t.as_user(null);
select t.ok(not has_function_privilege('anon', 'public.evidence_retention_status(date)', 'execute'), 'anon cannot call it');
select t.ok(provolatile = 's', 'status reader is stable (read-only)') from pg_proc where proname = 'evidence_retention_status';
