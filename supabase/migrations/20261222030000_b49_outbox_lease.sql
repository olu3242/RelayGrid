-- B49: outbox claim lease. outbox_claim marked rows 'processing' with no record of when or by whom, so events held by a
-- worker that died mid-batch (crash, OOM, deploy without drain) stayed 'processing' forever and were never retried.
-- Now each claim stamps claimed_at/claimed_by; a claim first returns expired leases to 'pending' (or 'dead' once attempts
-- are spent), and a stopping worker can hand back events it never started without spending an attempt.
-- Delivery stays at-least-once: handlers were already required to be idempotent (see worker.ts). Rows that were 'processing'
-- before this migration have no claimed_at and are reclaimed by the first claim after it.
alter table app_private.outbox add column claimed_at timestamptz, add column claimed_by text;
create index outbox_processing_idx on app_private.outbox (claimed_at) where status = 'processing';

insert into app_private.settings (key, value) values ('outbox_lease_seconds', '300') on conflict (key) do nothing;

create or replace function app_private.outbox_reclaim_stale() returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_lease int := greatest(30, coalesce((app_private.setting('outbox_lease_seconds'))::int, 300));
  v_n int;
begin
  update app_private.outbox set
    status = case when attempts >= max_attempts then 'dead' else 'pending' end,
    last_error = left(format('lease expired after %ss (worker %s stopped mid-event)', v_lease, coalesce(claimed_by, 'unknown')), 2000),
    next_attempt_at = now(), claimed_at = null, claimed_by = null
  where status = 'processing' and (claimed_at is null or claimed_at < now() - make_interval(secs => v_lease));
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

drop function app_private.outbox_claim(int);
create function app_private.outbox_claim(p_limit int default 20, p_worker text default null)
returns setof app_private.outbox language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.outbox_reclaim_stale();
  return query
  update app_private.outbox o set status = 'processing', attempts = o.attempts + 1, claimed_at = now(), claimed_by = left(p_worker, 120)
  where o.id in (select id from app_private.outbox where status = 'pending' and next_attempt_at <= now()
                 order by id limit p_limit for update skip locked)
  returning o.*;
end; $$;

-- A stopping worker returns events it claimed but never started; the attempt it was charged is refunded.
create or replace function app_private.outbox_release(p_ids bigint[], p_worker text) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  update app_private.outbox set status = 'pending', attempts = greatest(0, attempts - 1), claimed_at = null, claimed_by = null
  where id = any(p_ids) and status = 'processing' and claimed_by is not distinct from left(p_worker, 120);
  get diagnostics v_n = row_count;
  return v_n;
end; $$;

create or replace function app_private.outbox_complete(p_id bigint) returns void
language sql security definer set search_path = '' as $$
  update app_private.outbox set status = 'done', processed_at = now(), last_error = null, claimed_at = null, claimed_by = null
  where id = p_id and status = 'processing';
$$;

create or replace function app_private.outbox_fail(p_id bigint, p_error text) returns void
language sql security definer set search_path = '' as $$
  update app_private.outbox set
    status = case when attempts >= max_attempts then 'dead' else 'pending' end,
    last_error = left(p_error, 2000),
    next_attempt_at = now() + make_interval(secs => least(3600, (2 ^ attempts)::int * 5)),
    claimed_at = null, claimed_by = null
  where id = p_id and status = 'processing';
$$;

revoke all on function app_private.outbox_claim(int, text), app_private.outbox_reclaim_stale(), app_private.outbox_release(bigint[], text),
  app_private.outbox_complete(bigint) from public, anon, authenticated;
grant execute on function app_private.outbox_claim(int, text), app_private.outbox_reclaim_stale(), app_private.outbox_release(bigint[], text),
  app_private.outbox_complete(bigint) to service_role;
