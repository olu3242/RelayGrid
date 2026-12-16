-- B81 (L20): reviewable erasure lifecycle beyond database pseudonymization.
-- An approved erasure (decide_erasure, unchanged) now plans one task per external identity and per evidence object:
--   auth_account     -> deleted through the identity adapter (local: scrubbed local identity; hosted: provider admin API)
--   evidence_object  -> bytes deleted through the evidence store, unless a retention hold applies
-- Holds (legal hold, open order/case, dispute-evidence retention window) are re-checked every time a task is processed;
-- a held task resumes on its own once the hold ends. Failures back off and dead-letter into a human intervention.
-- R24 (legal basis, retention periods) is still a human gate: the periods used here are the existing retention_until values.
------------------------------------------------------------------------------------------------------------------------
create table public.erasure_tasks (
  id bigint generated always as identity primary key,
  privacy_request_id uuid not null references public.privacy_requests(id),
  user_id uuid not null,                                   -- no FK: the task outlives the auth account
  kind text not null check (kind in ('auth_account','evidence_object')),
  target_id text not null,
  status text not null default 'pending' check (status in ('pending','held','retrying','completed','dead')),
  hold_reason text,
  not_before timestamptz not null default now(),
  attempts int not null default 0,
  last_error text,
  outcome text,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (privacy_request_id, kind, target_id),
  check ((status = 'held') = (hold_reason is not null)),
  check ((status = 'completed') = (completed_at is not null))
);
create index erasure_tasks_due_idx on public.erasure_tasks (not_before) where status in ('pending','held','retrying');
alter table public.erasure_tasks enable row level security;
revoke all on public.erasure_tasks from public, anon, authenticated;
grant select on public.erasure_tasks to authenticated;
create policy erasure_tasks_read on public.erasure_tasks for select to authenticated
  using (app_private.is_platform_role(array['owner','admin']));

-- Why an evidence object may not be deleted yet (null = it may).
create or replace function app_private.erasure_evidence_hold(p_object uuid, p_as_of date) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when e.legal_hold then 'legal hold: ' || coalesce(e.legal_hold_reason, 'no reason recorded')
    when o.status not in ('settled','closed','cancelled','returned') then 'order not finished'
    when exists (select 1 from public.exceptions x where x.order_id = o.id and x.status not in ('resolved','closed')) then 'open exception or dispute'
    when e.retention_until >= p_as_of then 'retention window until ' || e.retention_until
  end
    from public.evidence_objects e join public.delivery_orders o on o.id = e.order_id where e.id = p_object
$$;
revoke all on function app_private.erasure_evidence_hold(uuid, date) from public;

-- Plan the tasks when an erasure request is approved (the request row is append-only afterwards, so this runs before update).
create or replace function app_private.plan_erasure_tasks() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_evidence int; v_held int;
begin
  if new.kind <> 'erasure' or old.status <> 'received' or new.status <> 'completed' then return new; end if;
  insert into public.erasure_tasks (privacy_request_id, user_id, kind, target_id) values (new.id, new.user_id, 'auth_account', new.user_id::text);
  insert into public.erasure_tasks (privacy_request_id, user_id, kind, target_id, status, hold_reason, not_before)
    select new.id, new.user_id, 'evidence_object', e.id::text,
           case when h.reason is null then 'pending' else 'held' end, h.reason,
           case when h.reason like 'retention window%' then (e.retention_until + 1)::timestamptz else now() end
      from public.evidence_objects e join public.delivery_orders d on d.id = e.order_id
      cross join lateral (select app_private.erasure_evidence_hold(e.id, current_date) reason) h
     where d.customer_user_id = new.user_id and e.status = 'active';
  get diagnostics v_evidence = row_count;
  select count(*) into v_held from public.erasure_tasks where privacy_request_id = new.id and status = 'held';
  new.result := new.result || jsonb_build_object(
    'auth_account', 'scheduled for deletion in the authentication provider',
    'evidence_objects', jsonb_build_object('scheduled', v_evidence, 'held', v_held),
    'lifecycle', 'erasure_tasks');
  perform app_private.emit('privacy.erasure_planned', null, new.id::text, jsonb_build_object('evidence', v_evidence, 'held', v_held));
  return new;
end; $$;
revoke all on function app_private.plan_erasure_tasks() from public;
create trigger privacy_requests_plan_erasure before update on public.privacy_requests
  for each row execute function app_private.plan_erasure_tasks();

-- Worker claim: re-evaluate holds, then lease due tasks (10 minutes) so two workers never process the same task.
create or replace function public.claim_erasure_tasks(p_now timestamptz default now(), p_limit int default 20)
returns table (id bigint, kind text, target_id text, user_id uuid, attempts int)
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  -- due holds are re-checked: released ones become pending, the rest keep waiting with their current reason
  update public.erasure_tasks t set status = case when h.reason is null then 'pending' else 'held' end, hold_reason = h.reason, updated_at = now(),
         not_before = case when h.reason is null then t.not_before when h.reason like 'retention window%' then (e.retention_until + 1)::timestamptz
                           else p_now + interval '1 day' end
    from public.evidence_objects e
    cross join lateral (select app_private.erasure_evidence_hold(e.id, (p_now at time zone 'America/Chicago')::date) reason) h
   where t.status = 'held' and t.kind = 'evidence_object' and t.not_before <= p_now and e.id = t.target_id::uuid;
  return query
    update public.erasure_tasks t set not_before = p_now + interval '10 minutes', attempts = t.attempts + 1, updated_at = now()
     where t.id in (select x.id from public.erasure_tasks x where x.status in ('pending','retrying') and x.not_before <= p_now
                     order by x.id limit greatest(1, least(p_limit, 100)) for update skip locked)
    returning t.id, t.kind, t.target_id, t.user_id, t.attempts;
end; $$;
revoke all on function public.claim_erasure_tasks(timestamptz, int) from public, anon, authenticated;
grant execute on function public.claim_erasure_tasks(timestamptz, int) to service_role;

-- Evidence step, run in the same transaction as the byte deletion: decide, mark purged, return the path to delete.
create or replace function public.erase_evidence_object(p_task bigint, p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.erasure_tasks; e public.evidence_objects; v_day date := (p_now at time zone 'America/Chicago')::date; v_hold text;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  select * into t from public.erasure_tasks where id = p_task and kind = 'evidence_object' for update;
  perform app_private.require(found and t.status in ('pending','retrying'), 'erasure task is not runnable', '22023');
  select * into e from public.evidence_objects where id = t.target_id::uuid for update;
  if e.status = 'purged' then
    update public.erasure_tasks set status = 'completed', completed_at = now(), outcome = 'already purged by retention', updated_at = now() where id = p_task;
    return jsonb_build_object('action', 'none', 'outcome', 'already purged by retention');
  end if;
  v_hold := app_private.erasure_evidence_hold(e.id, v_day);
  if v_hold is not null then
    update public.erasure_tasks set status = 'held', hold_reason = v_hold, updated_at = now(),
           not_before = case when v_hold like 'retention window%' then (e.retention_until + 1)::timestamptz else p_now + interval '1 day' end
     where id = p_task;
    return jsonb_build_object('action', 'held', 'reason', v_hold);
  end if;
  perform public.mark_evidence_purged(e.id, v_day);   -- re-checks retention, hold and open cases; logs the purge
  update public.erasure_tasks set status = 'completed', completed_at = now(), outcome = 'bytes deleted (' || e.backend || ')', updated_at = now()
   where id = p_task;
  perform app_private.audit(e.organization_id, 'privacy.evidence_erased', 'evidence_object', e.id::text, null,
    jsonb_build_object('privacy_request', t.privacy_request_id, 'sha256', e.sha256));
  return jsonb_build_object('action', 'delete', 'storage_path', e.storage_path, 'backend', e.backend);
end; $$;
revoke all on function public.erase_evidence_object(bigint, timestamptz) from public, anon, authenticated;
grant execute on function public.erase_evidence_object(bigint, timestamptz) to service_role;

-- Local identity store only. A hosted project's auth.users belongs to the identity provider (GoTrue) and is changed only
-- through its admin API, so this refuses wherever the provider's own schema is present.
create or replace function public.erase_local_identity(p_user uuid) returns text
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  perform app_private.require(not exists (select 1 from information_schema.columns where table_schema = 'auth' and table_name = 'users'
    and column_name = 'encrypted_password'), 'hosted identity provider detected: delete the account through the provider adapter', '0A000');
  perform app_private.require(exists (select 1 from public.profiles where id = p_user and account_status = 'erased'),
    'only an erased profile''s identity can be deleted', '22023');
  update auth.users set email = 'erased-' || left(p_user::text, 8) || '@erased.invalid' where id = p_user;
  return case when found then 'local identity scrubbed' else 'local identity not found' end;
end; $$;
revoke all on function public.erase_local_identity(uuid) from public, anon, authenticated;
grant execute on function public.erase_local_identity(uuid) to service_role;

create or replace function public.complete_erasure_task(p_task bigint, p_outcome text) returns void
language plpgsql security definer set search_path = '' as $$
declare t public.erasure_tasks;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  update public.erasure_tasks set status = 'completed', completed_at = now(), outcome = left(p_outcome, 200), last_error = null, updated_at = now()
   where id = p_task and kind = 'auth_account' and status in ('pending','retrying') returning * into t;
  perform app_private.require(found, 'erasure task is not runnable', '22023');
  perform app_private.audit(null, 'privacy.identity_erased', 'privacy_request', t.privacy_request_id::text, null, jsonb_build_object('outcome', t.outcome));
end; $$;
revoke all on function public.complete_erasure_task(bigint, text) from public, anon, authenticated;
grant execute on function public.complete_erasure_task(bigint, text) to service_role;

create or replace function public.erasure_task_failed(p_task bigint, p_error text, p_now timestamptz default now()) returns text
language plpgsql security definer set search_path = '' as $$
declare v_status text; v_max int := coalesce((app_private.setting('erasure_max_attempts') #>> '{}')::int, 5);
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  update public.erasure_tasks set last_error = left(p_error, 500), updated_at = now(),
         status = case when attempts >= v_max then 'dead' else 'retrying' end,
         not_before = p_now + make_interval(mins => least(60, 2 ^ attempts)::int)
   where id = p_task and status in ('pending','retrying') returning status into v_status;
  perform app_private.require(found, 'erasure task is not runnable', '22023');
  return v_status;
end; $$;
revoke all on function public.erasure_task_failed(bigint, text, timestamptz) from public, anon, authenticated;
grant execute on function public.erasure_task_failed(bigint, text, timestamptz) to service_role;

-- Human recovery for a dead-lettered task (after fixing the cause): owner/admin, privileged session, audited.
create or replace function public.retry_erasure_task(p_task bigint, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 10, 'a note of at least 10 characters is required', '22023');
  update public.erasure_tasks set status = 'retrying', attempts = 0, not_before = now(), updated_at = now() where id = p_task and status = 'dead';
  perform app_private.require(found, 'dead erasure task not found', 'P0002');
  perform app_private.audit(null, 'privacy.erasure_task_retried', 'erasure_task', p_task::text, null, jsonb_build_object('note', trim(p_note)));
end; $$;
revoke all on function public.retry_erasure_task(bigint, text) from public, anon;
grant execute on function public.retry_erasure_task(bigint, text) to authenticated;

insert into app_private.settings (key, value) values ('erasure_max_attempts', '5') on conflict (key) do nothing;

-- Dead-lettered erasure work is a human intervention (the legal response window keeps running).
alter table public.interventions drop constraint interventions_source_check,
  add constraint interventions_source_check check (source in ('worker','outbox','dead_letter','retry','provider','settlement','payout','exception','workflow',
    'sync_conflict','route_economics','routing','evidence','notification','inference','operating_cost','continuity','scheduler','provider_recon','privacy'));
alter function app_private.intervention_candidates() rename to intervention_candidates_b80;
create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b80()
  union all
  select 'privacy', 'erasure_task', t.id::text, 'high', format('Erasure of %s %s failed %s times', replace(t.kind, '_', ' '), left(t.target_id, 8), t.attempts),
         'An approved erasure is not finished: personal data may remain in the identity provider or evidence store', 'admin',
         'Read the error, fix the adapter or storage cause, then retry the task with a note', 'retry_erasure_task',
         array['owner','admin'], 1440, jsonb_build_object('privacy_request', t.privacy_request_id, 'last_error', t.last_error)
    from public.erasure_tasks t where t.status = 'dead'
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b80() from public;
