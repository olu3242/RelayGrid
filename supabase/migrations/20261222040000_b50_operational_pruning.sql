-- B50: bounded growth for purely operational tables. Business records (orders, ledger, audit, order events, evidence,
-- privacy requests) are NEVER pruned here; they follow their own retention rules (B26/B36, R24). This removes:
--   * outbox events completed ('done') more than outbox_done_retention_days ago. Dead letters are kept for review.
--   * rate-limit buckets whose window closed more than an hour ago (they can no longer affect any decision).
--   * heartbeats of workers silent for 30 days (decommissioned hosts).
-- Deletes are batch-limited so a backlog is worked down over several ticks without long locks.
insert into app_private.settings (key, value) values ('outbox_done_retention_days', '14') on conflict (key) do nothing;
create index outbox_done_idx on app_private.outbox (processed_at) where status = 'done';

create or replace function app_private.prune_operational(p_batch int default 5000) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_days int := greatest(1, coalesce((app_private.setting('outbox_done_retention_days'))::int, 14));
  v_batch int := least(greatest(coalesce(p_batch, 5000), 1), 50000);
  v_outbox int; v_buckets int; v_workers int;
begin
  delete from app_private.outbox where id in (
    select id from app_private.outbox where status = 'done' and processed_at < now() - make_interval(days => v_days) order by processed_at limit v_batch);
  get diagnostics v_outbox = row_count;
  delete from app_private.rate_limit_buckets b where (b.scope, b.subject, b.window_start) in (
    select x.scope, x.subject, x.window_start from app_private.rate_limit_buckets x join app_private.rate_limit_policies p on p.scope = x.scope
     where x.window_start + make_interval(secs => p.window_seconds) < now() - interval '1 hour' limit v_batch);
  get diagnostics v_buckets = row_count;
  delete from app_private.worker_heartbeats where last_beat_at < now() - interval '30 days';
  get diagnostics v_workers = row_count;
  return jsonb_build_object('outbox_done', v_outbox, 'rate_limit_buckets', v_buckets, 'worker_heartbeats', v_workers,
                            'outbox_retention_days', v_days, 'batch', v_batch);
end; $$;
revoke all on function app_private.prune_operational(int) from public, anon, authenticated;
grant execute on function app_private.prune_operational(int) to service_role;
