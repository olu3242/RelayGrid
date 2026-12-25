-- B81 (L20) erasure lifecycle: approved erasures plan provider-identity and evidence tasks; holds park evidence; the worker
-- contract (claim, evidence decision, local identity scrub, failure backoff, dead letter, human retry) is service-only.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
create temp table ids (k text primary key, v text); grant all on ids to public;
insert into auth.users values ('00000000-0000-0000-0000-0000000000d9', 'erase.b81@example.test'), ('00000000-0000-0000-0000-0000000000d8', 'fail.b81@example.test');

-- a synthetic customer with a finished order carrying two evidence objects (a legal hold before approval is a B44 blocker)
select t.as_user('00000000-0000-0000-0000-0000000000d9');
insert into ids values ('o', public.create_customer_order(t.order_payload('B81-1'), 'b81-client-0001'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
insert into ids select 'e1', public.register_evidence_object(v::uuid, 'evidence/' || app_private.platform_org_id() || '/' || v || '/pickup-a.png',
  repeat('a', 64), 'image/png', 100, 'local') from ids where k = 'o';
insert into ids select 'e2', public.register_evidence_object(v::uuid, 'evidence/' || app_private.platform_org_id() || '/' || v || '/pickup-b.png',
  repeat('b', 64), 'image/png', 100, 'local') from ids where k = 'o';
select public.transition_order((select v::uuid from ids where k = 'o'), 'cancelled', 'B81 erasure fixture');

select t.as_user('00000000-0000-0000-0000-0000000000d9');
insert into ids values ('r', public.request_erasure('closing my account'));
select t.as_user('00000000-0000-0000-0000-0000000000d8');
insert into ids values ('r8', public.request_erasure(null));

-- planning happens only on approval
select t.as_service(null);
select t.ok((select count(*) = 0 from public.erasure_tasks), 'B81: nothing is planned before a human approves');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
create temp table res as select public.decide_erasure((select v::uuid from ids where k = 'r'), true, 'approved after identity check by email reply') d; grant all on res to public;
select t.ok((select d ->> 'auth_account' = 'pending deletion in the authentication provider' from res), 'B81: decide_erasure itself is unchanged (B44 result)');
select t.ok((select result ->> 'auth_account' = 'scheduled for deletion in the authentication provider' and result ->> 'lifecycle' = 'erasure_tasks'
  and (result #>> '{evidence_objects,scheduled}')::int = 2 and (result #>> '{evidence_objects,held}')::int = 2
  from public.privacy_requests where id = (select v::uuid from ids where k = 'r')), 'B81: the stored result records the planned lifecycle');
select t.ok((select count(*) = 3 from public.erasure_tasks where privacy_request_id = (select v::uuid from ids where k = 'r')), 'B81: one identity task and one task per evidence object');
select t.ok((select count(*) = 2 from public.erasure_tasks where kind = 'evidence_object' and status = 'held'), 'B81: both evidence objects are held at approval');
select t.ok((select status = 'held' and hold_reason like 'retention window until %' and not_before::date = (select retention_until + 1 from public.evidence_objects where id = (select v::uuid from ids where k = 'e1'))
  from public.erasure_tasks where target_id = (select v from ids where k = 'e1')), 'B81: evidence inside its retention window waits until the window ends');
select t.as_service(null);
select t.ok((select count(*) = 1 from app_private.outbox where topic = 'privacy.erasure_planned'), 'B81: planning emits privacy.erasure_planned');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.decide_erasure((select v::uuid from ids where k = 'r8'), true, 'approved after identity check by email reply');

-- read access
select t.ok((select count(*) = 4 from public.erasure_tasks), 'B81: platform owner/admin read erasure tasks');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.erasure_tasks), 'B81: merchants cannot see erasure tasks');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((select count(*) = 0 from public.erasure_tasks), 'B81: finance cannot see erasure tasks');
select t.throws($$select * from public.claim_erasure_tasks()$$, '', 'B81: people cannot claim erasure work');
select t.throws($$select public.erase_local_identity('00000000-0000-0000-0000-0000000000d9')$$, '', 'B81: people cannot scrub identities');
select t.throws($$select public.complete_erasure_task(1, 'done')$$, '', 'B81: people cannot complete erasure tasks');
select t.as_user(null);
select t.throws($$select count(*) from public.erasure_tasks$$, 'permission denied', 'B81: anonymous callers cannot read erasure tasks');

-- worker contract, now: only the identity tasks are due
select t.as_service(null);
create temp table c1 as select * from public.claim_erasure_tasks(now(), 20); grant all on c1 to public;
select t.ok((select count(*) = 2 and bool_and(kind = 'auth_account') and bool_and(attempts = 1) from c1), 'B81: held evidence is not claimed; identity tasks are');
select t.ok((select count(*) = 0 from public.claim_erasure_tasks(now(), 20)), 'B81: a claim is leased (a second worker gets nothing)');
select t.ok((select public.erase_local_identity('00000000-0000-0000-0000-0000000000d9') = 'local identity scrubbed'), 'B81: the local identity is scrubbed');
select t.ok((select email = 'erased-00000000@erased.invalid' from auth.users where id = '00000000-0000-0000-0000-0000000000d9'), 'B81: the sign-in email no longer exists');
select t.throws($$select public.erase_local_identity('00000000-0000-0000-0000-0000000000c1')$$, 'only an erased profile', 'B81: an identity is scrubbed only after its profile was erased');
select public.complete_erasure_task((select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d9'), 'local: local identity scrubbed');
select t.ok((select status = 'completed' and completed_at is not null and outcome = 'local: local identity scrubbed'
  from public.erasure_tasks where id = (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d9')), 'B81: the identity task completes with its outcome');
select t.ok((select count(*) = 1 from public.audit_events where action = 'privacy.identity_erased'), 'B81: identity deletion audited');
select t.throws(format($$select public.complete_erasure_task(%s, 'again')$$, (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d9')), 'not runnable', 'B81: a completed task is final');

-- failures back off, then dead-letter into a privacy intervention
update app_private.settings set value = '3' where key = 'erasure_max_attempts';
select t.ok((select public.erasure_task_failed((select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8'), 'identity provider unreachable (TimeoutError)', now()) = 'retrying'),
  'B81: a failure is retried');
select t.ok((select not_before > now() and last_error like 'identity provider unreachable%' from public.erasure_tasks where id = (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8')),
  'B81: a retry waits (backoff) and keeps the error');
select public.claim_erasure_tasks(now() + interval '1 hour', 20);
select public.erasure_task_failed((select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8'), 'identity provider refused deletion (500)', now() + interval '1 hour');
select public.claim_erasure_tasks(now() + interval '3 hours', 20);
select t.ok((select public.erasure_task_failed((select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8'), 'identity provider refused deletion (500)', now() + interval '3 hours') = 'dead'),
  'B81: after the attempt limit the task is dead');
select t.ok((select count(*) = 1 from app_private.intervention_candidates() where source = 'privacy' and entity_kind = 'erasure_task'), 'B81: a dead erasure task is a privacy intervention');
select public.refresh_interventions();
select t.ok((select count(*) = 1 from public.interventions where source = 'privacy' and status = 'open'), 'B81: refresh_interventions opens it');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.retry_erasure_task(%s, 'merchant retrying erasure')$$, (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8')), 'owner/admin only', 'B81: only platform owner/admin retry');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.retry_erasure_task(%s, 'short')$$, (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8')), 'note', 'B81: a retry needs a note');
select public.retry_erasure_task((select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8'), 'provider credentials rotated; retrying deletion');
select t.as_service(null);
select t.ok((select status = 'retrying' and attempts = 0 from public.erasure_tasks where id = (select id from c1 where user_id = '00000000-0000-0000-0000-0000000000d8')), 'B81: a human retry re-queues the task');
select t.ok((select count(*) = 0 from app_private.intervention_candidates() where source = 'privacy'), 'B81: the intervention clears once retried');
select t.ok((select count(*) = 1 from public.audit_events where action = 'privacy.erasure_task_retried'), 'B81: the retry is audited');

-- a legal hold placed after approval (e.g. a claim filed later) keeps that object; the other is purged after its window
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_evidence_legal_hold((select v::uuid from ids where k = 'e2'), true, 'synthetic insurance claim under review');
select t.as_service(null);
create temp table c2 as select * from public.claim_erasure_tasks(now() + interval '400 days', 20); grant all on c2 to public;
select t.ok((select count(*) = 1 from c2 where kind = 'evidence_object' and target_id = (select v from ids where k = 'e1')), 'B81: the evidence task resumes when its retention window ends');
select t.ok((select status = 'held' and hold_reason = 'legal hold: synthetic insurance claim under review' and not_before > now() + interval '400 days' from public.erasure_tasks where target_id = (select v from ids where k = 'e2')), 'B81: a legal hold keeps its task held, with the current reason');
create temp table d1 as select public.erase_evidence_object((select id from c2 where target_id = (select v from ids where k = 'e1')), now() + interval '400 days') d; grant all on d1 to public;
select t.ok((select d ->> 'action' = 'delete' and d ->> 'storage_path' like 'evidence/%/pickup-a.png' and d ->> 'backend' = 'local' from d1), 'B81: the worker is told which bytes to delete');
select t.ok((select status = 'purged' from public.evidence_objects where id = (select v::uuid from ids where k = 'e1')), 'B81: the evidence record is marked purged');
select t.ok((select count(*) = 1 from public.evidence_access_log where object_id = (select v::uuid from ids where k = 'e1') and action = 'purge'), 'B81: the purge is logged');
select t.ok((select status = 'completed' and outcome = 'bytes deleted (local)' from public.erasure_tasks where target_id = (select v from ids where k = 'e1')), 'B81: the evidence task completes');
select t.ok((select count(*) = 1 from public.audit_events where action = 'privacy.evidence_erased'), 'B81: evidence erasure audited');

-- a hold that appears after claiming is respected at run time
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_evidence_legal_hold((select v::uuid from ids where k = 'e2'), false, 'claim closed; hold released');
select t.as_service(null);
create temp table c3 as select * from public.claim_erasure_tasks(now() + interval '401 days 2 hours', 20); grant all on c3 to public;
select t.ok((select count(*) = 1 from c3 where target_id = (select v from ids where k = 'e2')), 'B81: a released legal hold lets the task resume');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_evidence_legal_hold((select v::uuid from ids where k = 'e2'), true, 'new claim filed after the release');
select t.as_service(null);
select t.ok((select public.erase_evidence_object((select id from c3 where target_id = (select v from ids where k = 'e2')), now() + interval '401 days 2 hours') ->> 'action' = 'held'),
  'B81: a hold found at run time parks the task and deletes nothing');
select t.ok((select status = 'active' from public.evidence_objects where id = (select v::uuid from ids where k = 'e2')), 'B81: held evidence stays active');
select t.throws(format($$select public.erase_evidence_object(%s, now())$$, (select id from c3 where target_id = (select v from ids where k = 'e2'))), 'not runnable', 'B81: a held task cannot be run directly');
select t.ok((select count(*) = 0 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'erasure_tasks'
  and has_table_privilege('authenticated', c.oid, 'INSERT')), 'B81: nobody writes erasure tasks directly');
