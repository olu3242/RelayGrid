-- B36 evidence retention sweep: off by default, once per day, append-only run history, audited switch gated on R24.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';

select t.as_service(null);
select t.ok(app_private.setting('evidence_retention_sweep_enabled') = 'false'::jsonb, 'B36: the purge switch is off by default');
select t.ok(public.claim_evidence_retention_run(current_date, 'worker.test') is null, 'B36: no real sweep is granted while the switch is off');
select t.ok(public.claim_evidence_retention_run(current_date, 'worker.test', true) is not null, 'B36: a dry run is always allowed (it deletes nothing)');
select t.ok(public.claim_evidence_retention_run(current_date, 'worker.test', true) is not null, 'B36: dry runs are not limited to one per day');

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.claim_evidence_retention_run(current_date, 'me')$$, 'permission denied', 'B36: users cannot claim a sweep');
select t.throws($$select public.set_evidence_retention_sweep(true, 'turn on the purge for the pilot')$$, 'owner/admin only', 'B36: dispatcher cannot switch the purge');
select t.ok((select count(*) = 0 from public.evidence_retention_runs), 'B36: dispatcher cannot read sweep history');

select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.set_evidence_retention_sweep(true, 'short')$$, 'reason', 'B36: switching needs a reason');
select t.throws($$select public.set_evidence_retention_sweep(true, 'turn on the purge for the pilot')$$, 'R24 PASS',
  'B36: the purge cannot be enabled before the retention policy (R24) is recorded as PASS');
select public.record_readiness_evidence('R24', 'PASS', 'privacy and retention policy published at /privacy, version 1', 'policy v1', 'production', 'abcdef1', 'public site', null, null);
select public.set_evidence_retention_sweep(true, 'R24 published; purge enabled for the pilot');
select t.ok((select count(*) = 1 from public.audit_events where action = 'evidence.retention_sweep_set'), 'B36: switching the purge is audited');
select t.ok((select count(*) = 2 from public.evidence_retention_runs where dry_run), 'B36: owner reads sweep history');

select t.as_service(null);
create temp table run as select public.claim_evidence_retention_run(current_date, 'worker.a') id; grant all on run to public;
select t.ok((select id is not null from run), 'B36: with the switch on, the first worker is granted the day');
select t.ok(public.claim_evidence_retention_run(current_date, 'worker.b') is null, 'B36: a second worker is not granted the same day');
select t.throws(format($$select public.finish_evidence_retention_run(%L, 1, 0, '{}')$$, (select id from run)), 'JSON array', 'B36: failures must be an array');
select public.finish_evidence_retention_run((select id from run), 2, 1, '[{"path":"evidence/x","error":"storage timeout"}]');
select t.ok((select failed = 1 and purged = 1 and candidates = 2 and finished_at is not null from public.evidence_retention_runs where id = (select id from run)),
  'B36: the run records candidates, purged and failures');
select t.ok(exists (select 1 from app_private.outbox where topic = 'evidence.purge_failed'), 'B36: a run with failures emits evidence.purge_failed');
select t.throws(format($$select public.finish_evidence_retention_run(%L, 0, 0, '[]')$$, (select id from run)), 'already finished', 'B36: a run finishes once');
select t.throws(format($$update public.evidence_retention_runs set purged = 0 where id = %L$$, (select id from run)), 'append-only', 'B36: completed runs cannot be rewritten');
select t.throws(format($$delete from public.evidence_retention_runs where id = %L$$, (select id from run)), 'append-only', 'B36: runs cannot be deleted');
select t.ok(public.claim_evidence_retention_run(current_date + 1, 'worker.b') is not null, 'B36: the next day can be claimed');
