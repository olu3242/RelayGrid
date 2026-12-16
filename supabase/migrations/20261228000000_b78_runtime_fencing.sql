-- B78: runtime fencing (resolves L21).
-- Before: a handler ran in one transaction and outbox_complete in another. A handler that outlived the 300 s lease could be
-- reclaimed and run a second time, and a stale worker could still complete or fail a row another worker now held.
-- Now:
--   * every claim increments outbox.lease_epoch (a fencing token);
--   * the worker runs fence -> handler -> complete in ONE transaction. outbox_fence() locks the row and checks the epoch and
--     owner, so effects and completion commit together or not at all (transactional consumption);
--   * reclaim skips rows whose lock is held by a live handler transaction: a handler that runs past the lease is not
--     duplicated, and a worker that died releases its lock with its connection;
--   * a stale worker (lease lost before it started) is fenced: no effect, no completion; its fail() cannot clobber the row;
--   * agent runs carry the source event (dedupe key), so even a redelivered event records one run;
--   * runtime_recovery_log records lease expiries, fenced attempts, releases and requeues; runtime_status() exposes queue
--     depth, ages, retries, dead letters, owners and recovery history to platform operations.

alter table app_private.outbox add column lease_epoch bigint not null default 0;

create table app_private.runtime_recovery_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null check (kind in ('lease_expired','fenced','released','requeued','dead_lettered')),
  outbox_id bigint,
  topic text,
  worker text,
  lease_epoch bigint,
  detail text
);
create index runtime_recovery_log_at_idx on app_private.runtime_recovery_log (at desc);
revoke all on app_private.runtime_recovery_log from public, anon, authenticated;

-- Reclaim expired leases, skipping rows locked by a live handler transaction (implicit heartbeat).
create or replace function app_private.outbox_reclaim_stale() returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_lease int := greatest(30, coalesce((app_private.setting('outbox_lease_seconds'))::int, 300));
  v_n int;
begin
  with stale as (
    select id from app_private.outbox
    where status = 'processing' and (claimed_at is null or claimed_at < now() - make_interval(secs => v_lease))
    for update skip locked
  ), upd as (
    update app_private.outbox o set
      status = case when o.attempts >= o.max_attempts then 'dead' else 'pending' end,
      last_error = left(format('lease expired after %ss (worker %s stopped mid-event)', v_lease, coalesce(o.claimed_by, 'unknown')), 2000),
      next_attempt_at = now(), claimed_at = null, claimed_by = null
    from stale where o.id = stale.id
    returning o.id, o.topic, o.status, o.lease_epoch, o.last_error
  )
  insert into app_private.runtime_recovery_log (kind, outbox_id, topic, lease_epoch, detail)
  select case when status = 'dead' then 'dead_lettered' else 'lease_expired' end, id, topic, lease_epoch, last_error from upd;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

drop function app_private.outbox_claim(int, text);
create function app_private.outbox_claim(p_limit int default 20, p_worker text default null)
returns setof app_private.outbox language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.outbox_reclaim_stale();
  return query
  update app_private.outbox o set status = 'processing', attempts = o.attempts + 1, claimed_at = now(),
    claimed_by = left(p_worker, 120), lease_epoch = o.lease_epoch + 1
  where o.id in (select id from app_private.outbox where status = 'pending' and next_attempt_at <= now()
                 order by id limit p_limit for update skip locked)
  returning o.*;
end; $$;

-- Start of a handler transaction: lock the row and prove the lease is still ours. Returns false (and logs) when fenced.
-- Sets app.source_event so effects recorded in this transaction can dedupe on the event.
create or replace function app_private.outbox_fence(p_id bigint, p_epoch bigint, p_worker text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare r app_private.outbox;
begin
  select * into r from app_private.outbox where id = p_id for update;
  if not found or r.status <> 'processing' or r.lease_epoch <> p_epoch or r.claimed_by is distinct from left(p_worker, 120) then
    insert into app_private.runtime_recovery_log (kind, outbox_id, topic, worker, lease_epoch, detail)
    values ('fenced', p_id, r.topic, left(p_worker, 120), p_epoch,
            format('lease lost: row is %s at epoch %s held by %s', coalesce(r.status, 'gone'), coalesce(r.lease_epoch::text, '-'), coalesce(r.claimed_by, 'nobody')));
    return false;
  end if;
  perform set_config('app.source_event', 'outbox:' || p_id, true);
  return true;
end; $$;

-- Fenced completion, called in the handler's transaction. Raises if the lease was lost, rolling the effects back.
create function app_private.outbox_complete(p_id bigint, p_epoch bigint, p_worker text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update app_private.outbox set status = 'done', processed_at = now(), last_error = null, claimed_at = null, claimed_by = null
  where id = p_id and status = 'processing' and lease_epoch = p_epoch and claimed_by is not distinct from left(p_worker, 120);
  if not found then raise exception 'outbox % lease lost at epoch %', p_id, p_epoch using errcode = '40001'; end if;
end; $$;

-- Fenced failure (separate transaction after the handler rolled back). A stale worker's failure is ignored and logged.
create function app_private.outbox_fail(p_id bigint, p_epoch bigint, p_worker text, p_error text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  update app_private.outbox set
    status = case when attempts >= max_attempts then 'dead' else 'pending' end,
    last_error = left(p_error, 2000),
    next_attempt_at = now() + make_interval(secs => least(3600, (2 ^ attempts)::int * 5)),
    claimed_at = null, claimed_by = null
  where id = p_id and status = 'processing' and lease_epoch = p_epoch and claimed_by is not distinct from left(p_worker, 120)
  returning status into v_status;
  if not found then
    insert into app_private.runtime_recovery_log (kind, outbox_id, worker, lease_epoch, detail)
    values ('fenced', p_id, left(p_worker, 120), p_epoch, 'stale failure ignored: ' || left(p_error, 300));
    return false;
  end if;
  if v_status = 'dead' then
    insert into app_private.runtime_recovery_log (kind, outbox_id, topic, worker, lease_epoch, detail)
    select 'dead_lettered', id, topic, left(p_worker, 120), p_epoch, last_error from app_private.outbox where id = p_id;
  end if;
  return true;
end; $$;

-- Release now also logs.
create or replace function app_private.outbox_release(p_ids bigint[], p_worker text) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  with upd as (
    update app_private.outbox set status = 'pending', attempts = greatest(0, attempts - 1), claimed_at = null, claimed_by = null
    where id = any(p_ids) and status = 'processing' and claimed_by is not distinct from left(p_worker, 120)
    returning id, topic, lease_epoch
  )
  insert into app_private.runtime_recovery_log (kind, outbox_id, topic, worker, lease_epoch, detail)
  select 'released', id, topic, left(p_worker, 120), lease_epoch, 'claimed but not started at shutdown' from upd;
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

-- Requeues are recovery history too.
create or replace function app_private.runtime_log_requeue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.status = 'dead' and new.status = 'pending' then
    insert into app_private.runtime_recovery_log (kind, outbox_id, topic, lease_epoch, detail)
    values ('requeued', new.id, new.topic, new.lease_epoch, 'dead letter returned to the queue');
  end if;
  return new;
end; $$;
create trigger outbox_runtime_requeue after update of status on app_private.outbox
  for each row when (old.status = 'dead' and new.status = 'pending') execute function app_private.runtime_log_requeue();

revoke all on function app_private.outbox_claim(int, text), app_private.outbox_reclaim_stale(), app_private.outbox_release(bigint[], text),
  app_private.outbox_fence(bigint, bigint, text), app_private.outbox_complete(bigint, bigint, text),
  app_private.outbox_fail(bigint, bigint, text, text), app_private.runtime_log_requeue() from public, anon, authenticated;
grant execute on function app_private.outbox_claim(int, text), app_private.outbox_reclaim_stale(), app_private.outbox_release(bigint[], text),
  app_private.outbox_fence(bigint, bigint, text), app_private.outbox_complete(bigint, bigint, text),
  app_private.outbox_fail(bigint, bigint, text, text) to service_role;

-- Agent runs dedupe on the source event: a redelivered event records one run (and one escalation).
alter table public.agent_runs add column source_event text;
create unique index agent_runs_source_event_idx on public.agent_runs (agent_code, source_event) where source_event is not null;

create or replace function public.record_agent_run(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare d public.agent_definitions; v_id uuid; v_status text := p->>'status';
  v_src text := nullif(current_setting('app.source_event', true), '');
begin
  select * into d from public.agent_definitions where code = p->>'agent';
  perform app_private.require(found, 'unknown agent', '22023');
  if v_src is not null then
    select id into v_id from public.agent_runs where agent_code = d.code and source_event = v_src;
    if found then return v_id; end if;
  end if;
  if not d.enabled and v_status <> 'killed' then
    raise exception 'agent % is killed: run must be recorded as killed', d.code using errcode = '42501';
  end if;
  perform app_private.require(p->>'mode' <> 'deterministic_fallback' or length(coalesce(p->>'fallback_reason','')) > 0,
    'fallback runs must state why the model was not used', '22023');
  if v_status in ('proposed','escalated') then
    perform app_private.require((p->>'capability') = any(d.capabilities), format('capability %s not granted to %s', p->>'capability', d.code));
    perform app_private.require((p->>'trigger') = any(d.triggers), 'trigger not subscribed', '22023');
    perform app_private.require(coalesce((p->>'cost_cents')::int, 0) <= d.max_cost_cents, 'agent cost limit exceeded', '22023');
    perform app_private.require(v_status = 'escalated' or (p->>'confidence')::numeric >= d.confidence_threshold,
                                'low-confidence proposal must be escalated', '22023');
  end if;
  insert into public.agent_runs (agent_code, trigger, organization_id, status, mode, action, capability, confidence, proposal, evidence,
                                 denial_reason, attempts, cost_cents, started_at, finished_at, instruction_version, fallback_reason, event_type, source_event)
  values (d.code, p->>'trigger', nullif(p->>'organization_id','')::uuid, v_status, p->>'mode', p->>'action', p->>'capability',
          (p->>'confidence')::numeric, p->'proposal', coalesce(array(select jsonb_array_elements_text(p->'evidence')), '{}'),
          p->>'denial_reason', coalesce((p->>'attempts')::int, 0), coalesce((p->>'cost_cents')::int, 0),
          coalesce((p->>'started_at')::timestamptz, now()), coalesce((p->>'finished_at')::timestamptz, now()),
          p->>'instruction_version', p->>'fallback_reason', p->>'event_type', v_src)
  returning id into v_id;
  if v_status = 'escalated' then
    perform app_private.emit('agent.escalated', nullif(p->>'organization_id','')::uuid, v_id::text, jsonb_build_object('agent', d.code, 'action', p->>'action'));
  end if;
  return v_id;
end; $$;

-- Runtime observability for platform operations.
create or replace function public.runtime_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_lease int := greatest(30, coalesce((app_private.setting('outbox_lease_seconds'))::int, 300));
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  return jsonb_build_object(
    'lease_seconds', v_lease,
    'depth', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from app_private.outbox
              where status <> 'done' group by status) s),
    'oldest_pending_seconds', (select extract(epoch from now() - min(created_at))::int from app_private.outbox where status = 'pending'),
    'topics', (select coalesce(jsonb_agg(t order by t->>'topic'), '[]') from (
      select jsonb_build_object('topic', topic, 'pending', count(*) filter (where status = 'pending'),
        'processing', count(*) filter (where status = 'processing'), 'retrying', count(*) filter (where status = 'pending' and attempts > 0),
        'dead', count(*) filter (where status = 'dead'),
        'oldest_seconds', extract(epoch from now() - min(created_at) filter (where status in ('pending','processing')))::int) t
      from app_private.outbox where status <> 'done' group by topic) x),
    'in_flight', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'topic', topic, 'owner', claimed_by, 'epoch', lease_epoch, 'attempts', attempts,
        'lease_age_seconds', extract(epoch from now() - claimed_at)::int, 'expired', claimed_at < now() - make_interval(secs => v_lease)) order by id), '[]')
      from app_private.outbox where status = 'processing'),
    'retrying', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'topic', topic, 'attempts', attempts, 'max_attempts', max_attempts,
        'next_attempt_at', next_attempt_at, 'last_error', left(last_error, 200),
        'next_action', 'automatic retry at next_attempt_at; dead-letters after max_attempts') order by next_attempt_at), '[]')
      from (select * from app_private.outbox where status = 'pending' and attempts > 0 order by next_attempt_at limit 50) r),
    'dead', (select jsonb_build_object('count', count(*), 'next_action', 'requeue from Workflows or Health once the cause is fixed', 'owner', 'admin')
      from app_private.outbox where status = 'dead'),
    'recovery', (select coalesce(jsonb_agg(jsonb_build_object('at', at, 'kind', kind, 'outbox_id', outbox_id, 'topic', topic, 'worker', worker,
        'epoch', lease_epoch, 'detail', detail) order by id desc), '[]')
      from (select * from app_private.runtime_recovery_log order by id desc limit 30) l),
    'scheduled', (select coalesce(jsonb_agg(jsonb_build_object('job', job, 'run_key', run_key, 'status', status, 'attempts', attempts,
        'next_attempt_at', next_attempt_at, 'last_error', left(last_error, 200)) order by updated_at desc), '[]')
      from (select * from public.scheduled_job_runs where status <> 'succeeded' order by updated_at desc limit 20) j)
  );
end; $$;
revoke all on function public.runtime_status() from public, anon;
grant execute on function public.runtime_status() to authenticated, service_role;

-- Old unfenced signatures stay for SQL fixtures and pre-B78 tests; the worker uses the fenced ones.
comment on function app_private.outbox_complete(bigint) is 'unfenced (pre-B78); the worker uses outbox_complete(id, epoch, worker)';
comment on function app_private.outbox_fail(bigint, text) is 'unfenced (pre-B78); the worker uses outbox_fail(id, epoch, worker, error)';
