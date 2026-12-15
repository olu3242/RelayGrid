-- B33 reliability: worker heartbeats, one operational health snapshot, rule-based alerts (raised and cleared by the
-- worker, acknowledged by people), dead-letter requeue with audit. Low cost by design: everything lives in Postgres.

insert into app_private.settings (key, value, updated_at) values
  ('alert_thresholds', '{"worker_stale_seconds":120,"outbox_backlog_seconds":300,"unplanned_ready_minutes":30,"inference_budget_pct":80}', now())
on conflict (key) do nothing;

create table app_private.worker_heartbeats (
  worker_id text primary key check (worker_id ~ '^[a-z0-9._:-]{3,80}$'),
  started_at timestamptz not null default now(),
  last_beat_at timestamptz not null default now(),
  processed bigint not null default 0, failed bigint not null default 0,
  version text, detail jsonb not null default '{}'
);

create or replace function public.worker_heartbeat(p_worker text, p_processed int, p_failed int, p_version text default null, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  insert into app_private.worker_heartbeats as w (worker_id, processed, failed, version, detail)
  values (p_worker, greatest(p_processed, 0), greatest(p_failed, 0), p_version, coalesce(p_detail, '{}'))
  on conflict (worker_id) do update set last_beat_at = now(), processed = w.processed + greatest(p_processed, 0),
    failed = w.failed + greatest(p_failed, 0), version = coalesce(excluded.version, w.version), detail = excluded.detail;
end; $$;
revoke all on function public.worker_heartbeat(text, int, int, text, jsonb) from public, anon, authenticated;
grant execute on function public.worker_heartbeat(text, int, int, text, jsonb) to service_role;

-- One snapshot of everything the founder ops console and the alert rules need. Counts only: no PII.
create or replace function app_private.health_snapshot() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'at', now(),
    'outbox', (select jsonb_build_object(
        'pending', count(*) filter (where status = 'pending'),
        'processing', count(*) filter (where status = 'processing'),
        'retrying', count(*) filter (where status = 'pending' and attempts > 0),
        'dead', count(*) filter (where status = 'dead'),
        'oldest_pending_seconds', coalesce(extract(epoch from now() - min(created_at) filter (where status = 'pending' and next_attempt_at <= now()))::int, 0),
        'done_last_hour', count(*) filter (where status = 'done' and processed_at > now() - interval '1 hour'))
      from app_private.outbox),
    'workers', coalesce((select jsonb_agg(jsonb_build_object('worker_id', worker_id, 'age_seconds', extract(epoch from now() - last_beat_at)::int,
        'processed', processed, 'failed', failed, 'version', version) order by last_beat_at desc) from app_private.worker_heartbeats), '[]'),
    'orders', (select jsonb_build_object(
        'ready_unplanned_stale', count(*) filter (where status = 'ready_for_pickup' and updated_at < now() - make_interval(mins =>
            coalesce((app_private.setting('alert_thresholds')->>'unplanned_ready_minutes')::int, 30))),
        'active', count(*) filter (where status in ('planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff')),
        'on_hold', count(*) filter (where status = 'on_hold'), 'failed_today', count(*) filter (where status = 'failed' and updated_at::date = current_date))
      from public.delivery_orders),
    'routes', (select jsonb_build_object('economic_rejected', count(*) filter (where economic_status = 'rejected'),
        'economic_deferred', count(*) filter (where economic_status = 'deferred'),
        'low_quality_unavailable', count(*) filter (where route_quality = 'UNAVAILABLE' and status in ('planned','offered','assigned')))
      from public.routes where created_at > now() - interval '7 days'),
    'exceptions', (select jsonb_build_object('open_sev1_sev2', count(*) filter (where status in ('open','acknowledged') and severity in ('sev1','sev2')),
        'overdue', count(*) filter (where status in ('open','acknowledged') and due_at < now())) from public.exceptions),
    'payments', (select jsonb_build_object('failed', count(*) filter (where status = 'FAILED'), 'disputed', count(*) filter (where status = 'DISPUTED'))
      from public.payment_intents),
    'payouts', (select jsonb_build_object('failed', count(*) filter (where status = 'FAILED'), 'held', count(*) filter (where status = 'HELD'))
      from public.payout_instructions),
    'notifications', (select jsonb_build_object('failed_24h', count(*) filter (where outcome = 'failed'),
        'deferred_24h', count(*) filter (where outcome = 'deferred_quiet_hours')) from public.notification_deliveries where at > now() - interval '24 hours'),
    'evidence', jsonb_build_object('missing_24h', (select count(*) from app_private.outbox where topic = 'evidence.missing' and created_at > now() - interval '24 hours')),
    'inference', coalesce((select jsonb_build_object('budget_cents', budget_cents, 'spent_cents', spent_cents,
        'pct', case when budget_cents > 0 then round(100.0 * spent_cents / budget_cents) else 0 end)
      from public.inference_budgets where period = date_trunc('month', now())::date), '{"budget_cents":0,"spent_cents":0,"pct":0}')
  );
$$;
revoke all on function app_private.health_snapshot() from public;

create or replace function public.ops_health() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  return app_private.health_snapshot();
end; $$;
revoke all on function public.ops_health() from public, anon;
grant execute on function public.ops_health() to authenticated, service_role;

-- ---------- alerts ----------
create table public.ops_alerts (
  id uuid primary key default gen_random_uuid(),
  rule text not null check (rule in ('worker_missing','worker_stale','outbox_backlog','dead_letters','capacity_shortage','route_economics',
    'routing_unavailable','exceptions_overdue','payment_failures','payout_failures','notification_failures','evidence_missing','inference_budget')),
  severity text not null check (severity in ('critical','warning','info')),
  status text not null default 'open' check (status in ('open','acknowledged','resolved')),
  summary text not null, detail jsonb not null default '{}',
  opened_at timestamptz not null default now(), last_seen_at timestamptz not null default now(),
  acknowledged_by uuid references auth.users(id), acknowledged_at timestamptz, ack_note text,
  resolved_at timestamptz
);
create unique index ops_alerts_one_active_per_rule on public.ops_alerts (rule) where status <> 'resolved';
alter table public.ops_alerts enable row level security;
revoke all on public.ops_alerts from anon, authenticated;
grant select on public.ops_alerts to authenticated;
create policy ops_alerts_staff_read on public.ops_alerts for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

-- Raise/refresh/resolve alerts from the snapshot. Idempotent: at most one active alert per rule.
create or replace function public.evaluate_alerts() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := app_private.health_snapshot(); th jsonb := coalesce(app_private.setting('alert_thresholds'), '{}');
  r record; v_raised int := 0; v_resolved int := 0; v_active text[] := '{}';
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  for r in
    select * from (values
      ('worker_missing', 'critical', jsonb_array_length(s->'workers') = 0, 'No worker has ever reported a heartbeat: outbox events are not being processed.'),
      ('worker_stale', 'critical', jsonb_array_length(s->'workers') > 0 and not exists (select 1 from jsonb_array_elements(s->'workers') w
          where (w->>'age_seconds')::int <= coalesce((th->>'worker_stale_seconds')::int, 120)), 'No worker heartbeat within the threshold.'),
      ('outbox_backlog', 'warning', (s#>>'{outbox,oldest_pending_seconds}')::int > coalesce((th->>'outbox_backlog_seconds')::int, 300), 'Outbox events are waiting longer than the threshold.'),
      ('dead_letters', 'warning', (s#>>'{outbox,dead}')::int > 0, 'Dead-lettered events need review.'),
      ('capacity_shortage', 'warning', (s#>>'{orders,ready_unplanned_stale}')::int > 0, 'Ready orders are waiting for a route beyond the threshold.'),
      ('route_economics', 'info', (s#>>'{routes,economic_rejected}')::int + (s#>>'{routes,economic_deferred}')::int > 0, 'Routes were deferred or rejected by the economic gate this week.'),
      ('routing_unavailable', 'warning', (s#>>'{routes,low_quality_unavailable}')::int > 0, 'Active routes have no routing estimate (provider unavailable).'),
      ('exceptions_overdue', 'warning', (s#>>'{exceptions,overdue}')::int > 0 or (s#>>'{exceptions,open_sev1_sev2}')::int > 0, 'Open high-severity or overdue exceptions.'),
      ('payment_failures', 'warning', (s#>>'{payments,failed}')::int + (s#>>'{payments,disputed}')::int > 0, 'Payments failed or are disputed (simulation).'),
      ('payout_failures', 'warning', (s#>>'{payouts,failed}')::int > 0, 'Courier payouts failed (simulation).'),
      ('notification_failures', 'info', (s#>>'{notifications,failed_24h}')::int > 0, 'Notification delivery attempts failed in the last 24 h.'),
      ('evidence_missing', 'critical', (s#>>'{evidence,missing_24h}')::int > 0, 'Evidence objects referenced in the database are missing from storage.'),
      ('inference_budget', 'warning', (s#>>'{inference,pct}')::numeric >= coalesce((th->>'inference_budget_pct')::numeric, 80), 'AI inference spend is near the monthly budget.')
    ) x(rule, severity, firing, summary)
  loop
    if r.firing then
      v_active := array_append(v_active, r.rule);
      update public.ops_alerts set last_seen_at = now(), detail = s where rule = r.rule and status <> 'resolved';
      if not found then
        insert into public.ops_alerts (rule, severity, summary, detail) values (r.rule, r.severity, r.summary, s);
        perform app_private.emit('ops.alert_raised', app_private.platform_org_id(), r.rule, jsonb_build_object('severity', r.severity, 'summary', r.summary));
        v_raised := v_raised + 1;
      end if;
    else
      update public.ops_alerts set status = 'resolved', resolved_at = now() where rule = r.rule and status <> 'resolved';
      if found then v_resolved := v_resolved + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('raised', v_raised, 'resolved', v_resolved, 'active', to_jsonb(v_active));
end; $$;
revoke all on function public.evaluate_alerts() from public, anon, authenticated;
grant execute on function public.evaluate_alerts() to service_role;

create or replace function public.acknowledge_alert(p_alert uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 3, 'acknowledgement note required', '22023');
  update public.ops_alerts set status = 'acknowledged', acknowledged_by = (select auth.uid()), acknowledged_at = now(), ack_note = trim(p_note)
  where id = p_alert and status = 'open';
  perform app_private.require(found, 'alert not open', 'P0002');
  perform app_private.audit(app_private.platform_org_id(), 'ops.alert_acknowledged', 'ops_alert', p_alert::text, null, jsonb_build_object('note', trim(p_note)));
end; $$;
revoke all on function public.acknowledge_alert(uuid, text) from public, anon;
grant execute on function public.acknowledge_alert(uuid, text) to authenticated;

-- Dead letters: visible to staff (topic/error only), requeued by owner/admin with a reason; never edited or dropped.
create or replace function public.list_dead_letters(p_limit int default 50)
returns table (id bigint, topic text, aggregate_id text, attempts int, last_error text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform operations only');
  return query select o.id, o.topic, o.aggregate_id, o.attempts, o.last_error, o.created_at from app_private.outbox o
    where o.status = 'dead' order by o.id desc limit least(greatest(p_limit, 1), 200);
end; $$;
revoke all on function public.list_dead_letters(int) from public, anon;
grant execute on function public.list_dead_letters(int) to authenticated;

create or replace function public.requeue_dead_letter(p_id bigint, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'owner or admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'reason required', '22023');
  update app_private.outbox set status = 'pending', attempts = 0, next_attempt_at = now() where id = p_id and status = 'dead';
  perform app_private.require(found, 'dead letter not found', 'P0002');
  perform app_private.audit(app_private.platform_org_id(), 'outbox.requeued', 'outbox', p_id::text, jsonb_build_object('status', 'dead'),
    jsonb_build_object('status', 'pending', 'reason', trim(p_reason)));
end; $$;
revoke all on function public.requeue_dead_letter(bigint, text) from public, anon;
grant execute on function public.requeue_dead_letter(bigint, text) to authenticated;
