-- B68 — Founder-facing intervention queue, durable offline-sync conflicts, continuity escalation.
-- Every actionable issue becomes one intervention per (source, entity) with severity, business impact, affected entity,
-- owner, recommended response, resolution deadline, authorized recovery action and an append-only history.
-- Candidates are computed from the source tables directly (not from ops_alerts), so a stopped worker is still detected
-- when any staff member opens the queue.

-- ---------- settings ----------
insert into app_private.settings (key, value) values
  ('intervention_thresholds', '{"worker_stale_seconds":120,"outbox_backlog_seconds":300,"retry_attempts":3,"unsettled_hours":24,
     "payout_held_hours":72,"sync_conflict_hours":24,"inference_budget_pct":80}'),
  ('operating_cost_alert_cents', '0'),          -- 0 = no threshold set (founder sets it); monthly fixed costs + inference spend
  ('backup_operator_user_id', 'null')           -- null = no backup operator staffed (L16/L25); never assumed
on conflict (key) do nothing;

-- ---------- offline sync conflicts (previously returned to the device only) ----------
create table public.courier_sync_conflicts (
  courier_user_id uuid not null references auth.users(id),
  client_event_id text not null,
  order_id uuid not null references public.delivery_orders(id),
  from_status text not null, to_status text not null, outcome text not null,
  captured_at timestamptz not null, received_at timestamptz not null default now(),
  reviewed_at timestamptz,
  primary key (courier_user_id, client_event_id)
);
create index courier_sync_conflicts_order_idx on public.courier_sync_conflicts(order_id);
alter table public.courier_sync_conflicts enable row level security;
revoke all on public.courier_sync_conflicts from anon, authenticated;
grant select on public.courier_sync_conflicts to authenticated;
create policy courier_sync_conflicts_read on public.courier_sync_conflicts for select to authenticated
  using (courier_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin','dispatcher']));

-- B25 body kept; a conflict is now recorded once (idempotent per client event) before it is returned.
create or replace function public.apply_offline_transition(p_order uuid, p_from text, p_to text, p_client_event_id text,
  p_captured_at timestamptz, p_reason text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_status text; v_order public.delivery_orders; v_scopes text[]; v_out text;
begin
  perform app_private.require(v_uid is not null, 'courier session required');
  perform app_private.require(coalesce(p_client_event_id, '') ~ '^[A-Za-z0-9_-]{8,100}$', 'malformed client_event_id', '22023');
  if exists (select 1 from public.courier_sync_receipts where courier_user_id = v_uid and client_event_id = p_client_event_id) then
    return 'duplicate';
  end if;
  perform app_private.require(p_captured_at <= now() + interval '5 minutes' and p_captured_at >= now() - interval '72 hours',
    'capture time outside the accepted offline window', '22023');
  select * into v_order from public.delivery_orders where id = p_order for update;
  perform app_private.require(found, 'order not found', 'P0002');
  v_scopes := app_private.order_actor_scopes(v_order);
  if not (v_scopes && array['courier','ops']) then
    -- No status oracle: only a courier who once accepted this order learns that it was taken off their route.
    if exists (select 1 from public.courier_sync_receipts where courier_user_id = v_uid and order_id = p_order)
       or exists (select 1 from public.custody_events where courier_user_id = v_uid and order_id = p_order)
       or exists (select 1 from public.route_stops rs join public.audit_events a
                    on a.action = 'route.reassigned' and a.entity_type = 'route' and a.entity_id = rs.route_id::text
                  where rs.order_id = p_order and a.after_data->>'previous_courier' = v_uid::text) then
      v_out := 'conflict:reassigned';
    else
      raise exception 'order not found' using errcode = 'P0002';
    end if;
  else
    v_status := v_order.status;
    if v_status <> p_from then v_out := 'conflict:' || v_status; end if;
  end if;
  if v_out is not null then
    insert into public.courier_sync_conflicts (courier_user_id, client_event_id, order_id, from_status, to_status, outcome, captured_at)
    values (v_uid, p_client_event_id, p_order, p_from, p_to, v_out, p_captured_at) on conflict do nothing;
    return v_out;
  end if;
  perform public.transition_order(p_order, p_to, p_reason);
  insert into public.courier_sync_receipts (courier_user_id, client_event_id, order_id, kind, from_status, to_status, captured_at)
  values (v_uid, p_client_event_id, p_order, 'transition', p_from, p_to, p_captured_at);
  return 'applied';
end; $$;

-- ---------- interventions ----------
create table public.interventions (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('worker','outbox','dead_letter','retry','provider','settlement','payout','exception','workflow',
    'sync_conflict','route_economics','routing','evidence','notification','inference','operating_cost','continuity')),
  entity_kind text not null, entity_id text not null,
  dedupe_key text not null,
  severity text not null check (severity in ('critical','high','medium','low')),
  summary text not null,
  business_impact text not null,
  owner_role text not null check (owner_role in ('owner','admin','dispatcher','finance')),
  assigned_to uuid references auth.users(id),
  recommended_response text not null,
  recovery_action text not null,               -- an RPC the recovery roles may call, or manual:<runbook section>
  recovery_roles text[] not null,
  due_at timestamptz not null,
  status text not null default 'open' check (status in ('open','acknowledged','escalated','resolved')),
  escalated_at timestamptz, escalation text,
  opened_at timestamptz not null default now(), last_seen_at timestamptz not null default now(),
  resolved_at timestamptz, resolved_by uuid references auth.users(id), resolution text,
  detail jsonb not null default '{}'
);
create unique index interventions_one_active on public.interventions(dedupe_key) where status <> 'resolved';
create index interventions_status_idx on public.interventions(status, severity, due_at);
create index interventions_assigned_to_idx on public.interventions(assigned_to);
create index interventions_resolved_by_idx on public.interventions(resolved_by);
alter table public.interventions enable row level security;
revoke all on public.interventions from anon, authenticated;
grant select on public.interventions to authenticated;
create policy interventions_staff_read on public.interventions for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

create table public.intervention_events (
  id bigint generated always as identity primary key,
  intervention_id uuid not null references public.interventions(id),
  at timestamptz not null default now(),
  actor_id uuid,                                  -- null = system
  action text not null check (action in ('opened','acknowledged','assigned','escalated','resolved','auto_resolved')),
  note text, detail jsonb not null default '{}'
);
create index intervention_events_iv_idx on public.intervention_events(intervention_id, id);
create trigger intervention_events_immutable before update or delete on public.intervention_events
  for each row execute function app_private.append_only();
alter table public.intervention_events enable row level security;
revoke all on public.intervention_events from anon, authenticated;
grant select on public.intervention_events to authenticated;
create policy intervention_events_staff_read on public.intervention_events for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

-- What needs a person right now. One row per (source, entity); sla_minutes sets the resolution deadline at first sight.
create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  with th as (select coalesce(app_private.setting('intervention_thresholds'), '{}') t),
  w as (select count(*) filter (where last_beat_at > now() - make_interval(secs => coalesce((select (t->>'worker_stale_seconds')::int from th), 120))) fresh,
               count(*) n, max(last_beat_at) last from app_private.worker_heartbeats)
  -- worker stopped or never started
  select 'worker', 'worker', 'all', 'critical',
         case when w.n = 0 then 'No worker has ever reported' else 'No worker heartbeat within the threshold' end,
         'Events, timers, recurring orders, pipeline sweeps and alerts are not processed; bookings are recorded but nothing downstream happens',
         'admin', 'Restart the worker process, then confirm the heartbeat and that the outbox drains', 'manual:RUNBOOKS#worker-restart',
         array['owner','admin'], 15, jsonb_build_object('workers', w.n, 'last_beat_at', w.last)
    from w where w.fresh = 0
  union all
  select 'outbox', 'outbox', 'backlog', 'high', 'Outbox events are waiting longer than the threshold',
         'Notifications, workflow steps and agent actions are delayed', 'admin',
         'Check worker health and throughput; scale or restart the worker', 'manual:RUNBOOKS#outbox-backlog', array['owner','admin'], 30,
         jsonb_build_object('oldest_pending_seconds', extract(epoch from now() - min(o.created_at))::int, 'pending', count(*))
    from app_private.outbox o where o.status = 'pending' and o.next_attempt_at <= now()
   having extract(epoch from now() - min(o.created_at)) > coalesce((select (t->>'outbox_backlog_seconds')::int from th), 300)
  union all
  select 'dead_letter', 'outbox_event', o.id::text, 'high', format('Dead-lettered event %s', o.topic),
         'The downstream effect of this event never happened', 'admin',
         'Read the last error, fix the cause, then requeue with a reason', 'requeue_dead_letter', array['owner','admin'], 240,
         jsonb_build_object('topic', o.topic, 'attempts', o.attempts, 'last_error', left(o.last_error, 300))
    from app_private.outbox o where o.status = 'dead'
  union all
  select 'retry', 'outbox_topic', o.topic, 'medium', format('Events of %s are retrying', o.topic),
         'Repeated handler failures; they will dead-letter if the cause persists', 'admin',
         'Read the last error; fix the handler or the data it depends on', 'manual:RUNBOOKS#outbox-retries', array['owner','admin'], 120,
         jsonb_build_object('retrying', count(*), 'max_attempts', max(o.attempts), 'last_error', left(max(o.last_error), 300))
    from app_private.outbox o where o.status = 'pending' and o.attempts >= coalesce((select (t->>'retry_attempts')::int from th), 3)
   group by o.topic
  union all
  -- B66 provider callbacks, stale intents, disputes and pending payouts
  select 'provider', q.target_kind, q.target_id::text,
         case when q.kind = 'provider_event' and q.detail in ('mismatch','rejected') then 'high' when q.kind = 'open_dispute' then 'high' else 'medium' end,
         format('%s: %s', replace(q.kind, '_', ' '), q.detail),
         case q.kind when 'open_dispute' then 'Merchant funds are held until the dispute closes'
                     when 'pending_payout' then 'A courier is waiting for money they earned'
                     else 'Our payment record may not match the provider' end,
         case when q.kind = 'pending_payout' then 'finance' else 'finance' end,
         case q.kind when 'provider_event' then 'Compare with the provider dashboard; reconcile or resolve with a note'
                     when 'open_dispute' then 'Assemble the custody evidence pack and respond before the provider deadline'
                     when 'pending_payout' then 'Confirm transfer status with the provider; re-instruct only after reconciliation'
                     else 'Confirm the intent with the provider and reconcile' end,
         case q.kind when 'provider_event' then 'resolve_provider_event' when 'open_dispute' then 'resolve_dispute' else 'reconcile_payment_intent' end,
         array['owner','finance'], 1440, jsonb_build_object('kind', q.kind, 'detail', q.detail, 'reason', q.reason, 'since', q.since)
    from public.payment_reconciliation_queue q
  union all
  select 'settlement', 'order', d.id::text, 'medium', 'Delivered order not settled',
         'Revenue and courier pay are not recognized; statements and payouts are incomplete', 'finance',
         'Settle the order, or open the exception that blocks it', 'settle_order', array['owner','finance'], 1440,
         jsonb_build_object('delivered_since', d.updated_at, 'merchant_reference', d.merchant_reference)
    from public.delivery_orders d
   where d.status = 'delivered' and d.updated_at < now() - make_interval(hours => coalesce((select (t->>'unsettled_hours')::int from th), 24))
  union all
  select 'payout', 'payout', p.id::text, case when p.status = 'FAILED' then 'high' else 'medium' end,
         case when p.status = 'FAILED' then 'Courier payout failed' else 'Courier payout held' end,
         'A courier has not received money they earned (it stays owed in the ledger)', 'finance',
         case when p.status = 'FAILED' then 'Confirm with the provider, correct the destination, then re-instruct'
              else 'Clear the hold reason (screening or review), then approve' end,
         case when p.status = 'FAILED' then 'create_payout_instruction' else 'release_payout_hold' end, array['owner','finance'], 1440,
         jsonb_build_object('status', p.status, 'amount_cents', p.amount_cents, 'since', p.updated_at)
    from public.payout_instructions p
   where p.status = 'FAILED'
      or (p.status = 'HELD' and p.updated_at < now() - make_interval(hours => coalesce((select (t->>'payout_held_hours')::int from th), 72)))
  union all
  select 'exception', 'exception', e.id::text, case when e.severity = 'sev1' then 'critical' when e.severity = 'sev2' then 'high' else 'medium' end,
         format('%s exception %s', e.severity, e.kind), 'A delivery problem is open past its deadline or at high severity', 'dispatcher',
         'Work the exception to resolution with root cause and evidence', 'resolve_exception', array['owner','admin','dispatcher'],
         greatest(1, extract(epoch from e.due_at - now())::int / 60),
         jsonb_build_object('kind', e.kind, 'due_at', e.due_at, 'order_id', e.order_id)
    from public.exceptions e
   where e.status in ('open','acknowledged') and (e.severity in ('sev1','sev2') or e.due_at < now())
  union all
  select 'workflow', 'workflow_instance', i.id::text, 'medium', format('%s stuck at %s', i.definition_code, coalesce(i.current_step, 'start')),
         'A business process has not progressed within its SLA', 'dispatcher',
         'Open the workflow, perform or unblock the waiting step', 'manual:WORKFLOW-OS#stuck', array['owner','admin','dispatcher'], 240,
         jsonb_build_object('definition', i.definition_code, 'waiting_for', i.waiting_for, 'last_progress_at', i.last_progress_at)
    from public.workflow_instances i join public.workflow_definitions d on d.code = i.definition_code and d.version = i.definition_version
   where i.status in ('running','waiting') and i.last_progress_at < now() - make_interval(mins => d.sla_minutes)
  union all
  select 'sync_conflict', 'order', c.order_id::text, 'medium', 'Offline courier update conflicted with the server',
         'The courier''s recorded action was not applied; custody may need review', 'dispatcher',
         'Confirm the real custody state with the courier and record it; mark the conflict reviewed', 'review_sync_conflicts',
         array['owner','admin','dispatcher'], 120,
         jsonb_build_object('conflicts', count(*), 'outcomes', jsonb_agg(distinct c.outcome), 'first', min(c.received_at))
    from public.courier_sync_conflicts c
   where c.reviewed_at is null and c.received_at > now() - make_interval(hours => coalesce((select (t->>'sync_conflict_hours')::int from th), 24))
   group by c.order_id
  union all
  select 'route_economics', 'route', r.id::text, 'low', format('Route %s by the economic gate', r.economic_status),
         'Orders on this route are not dispatched at current prices without breaking courier minimums', 'owner',
         'Consolidate with nearby demand or review the price with the merchant; never lower courier pay', 'manual:COURIER-ECONOMICS#gate',
         array['owner'], 1440, jsonb_build_object('economic_status', r.economic_status, 'created_at', r.created_at)
    from public.routes r where r.economic_status in ('rejected','deferred') and r.status = 'planned' and r.created_at > now() - interval '7 days'
  union all
  select 'routing', 'route', r.id::text, 'medium', 'Active route has no routing estimate',
         'Distance, pay basis and ETA are unverified for this route', 'dispatcher',
         'Check the routing engine; replan when it is back (the approximate estimate is used meanwhile)', 'manual:ROUTING-ENGINE#outage',
         array['owner','admin','dispatcher'], 60, jsonb_build_object('quality', r.route_quality)
    from public.routes r where r.route_quality = 'UNAVAILABLE' and r.status in ('planned','offered','assigned')
  union all
  select 'evidence', 'evidence', coalesce(o.aggregate_id, 'unknown'), 'critical', 'Evidence object missing from storage',
         'Proof of custody cannot be shown for a dispute or claim', 'admin',
         'Restore the object from backup; if lost, record the loss on the order', 'manual:RUNBOOKS#evidence-restore', array['owner','admin'], 240,
         jsonb_build_object('events', count(*), 'first', min(o.created_at))
    from app_private.outbox o where o.topic = 'evidence.missing' and o.created_at > now() - interval '24 hours' group by o.aggregate_id
  union all
  select 'notification', 'notifications', 'failed_24h', 'low', 'Notification deliveries failed in the last 24 h',
         'Recipients may not have been informed (capture mode: nothing is sent externally)', 'dispatcher',
         'Check the failure reasons; inform affected recipients manually if needed', 'manual:RUNBOOKS#notifications',
         array['owner','admin','dispatcher'], 1440, jsonb_build_object('failed', count(*))
    from public.notification_deliveries n where n.outcome = 'failed' and n.at > now() - interval '24 hours' having count(*) > 0
  union all
  select 'inference', 'inference_budget', b.period::text, 'medium', 'AI inference spend is near the monthly budget',
         'Agents fall back to deterministic logic once the budget is reached', 'owner',
         'Review usage; raise the budget only by an explicit founder decision', 'manual:AGENT-GOVERNANCE#budget', array['owner'], 1440,
         jsonb_build_object('budget_cents', b.budget_cents, 'spent_cents', b.spent_cents)
    from public.inference_budgets b
   where b.period = date_trunc('month', now())::date and b.budget_cents > 0
     and 100.0 * b.spent_cents / b.budget_cents >= coalesce((select (t->>'inference_budget_pct')::numeric from th), 80)
  union all
  select 'operating_cost', 'operating_cost', to_char(now(), 'YYYY-MM'), 'medium', 'Monthly operating cost is above the founder threshold',
         'Contribution margin may not cover fixed costs and the founder income target', 'owner',
         'Review fixed costs and spend in the economics registry', 'manual:FOUNDER-ECONOMICS#costs', array['owner'], 1440,
         jsonb_build_object('fixed_cents', x.fixed, 'inference_cents', x.inf, 'threshold_cents', x.cap)
    from (select (select coalesce(sum(monthly_cents), 0) from public.fixed_costs where active) fixed,
                 (select coalesce(sum(spent_cents), 0) from public.inference_budgets where period = date_trunc('month', now())::date) inf,
                 coalesce((app_private.setting('operating_cost_alert_cents'))::text::bigint, 0) cap) x
   where x.cap > 0 and x.fixed + x.inf > x.cap
  union all
  select 'continuity', 'backup_operator', 'unstaffed', 'low', 'No backup operator is staffed',
         'If the founder is unavailable, overdue items cannot be handed over (L16/L25)', 'owner',
         'Recruit and train a backup operator, then record them in founder settings', 'manual:BUSINESS-CONTINUITY#backup-operator',
         array['owner'], 10080, '{}'::jsonb
   where app_private.setting('backup_operator_user_id') is null or app_private.setting('backup_operator_user_id') = 'null'::jsonb
$$;
revoke all on function app_private.intervention_candidates() from public;

create or replace function app_private.intervention_event(p_id uuid, p_action text, p_note text, p_detail jsonb default '{}') returns void
language sql security definer set search_path = '' as $$
  insert into public.intervention_events (intervention_id, actor_id, action, note, detail) values (p_id, (select auth.uid()), p_action, p_note, coalesce(p_detail, '{}'));
$$;
revoke all on function app_private.intervention_event(uuid, text, text, jsonb) from public;

-- Idempotent refresh: open new items, refresh seen ones, auto-resolve cleared ones, escalate overdue ones.
-- Callable by the service (worker tick) and by platform staff (the queue page), so a stopped worker is still noticed.
create or replace function public.refresh_interventions() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c record; v_id uuid; v_new boolean; v_opened int := 0; v_resolved int := 0; v_escalated int := 0; v_keys text[] := '{}';
  v_backup jsonb := app_private.setting('backup_operator_user_id'); v_backup_user uuid; r public.interventions;
begin
  perform app_private.require((select auth.uid()) is null or app_private.is_platform_role(array['owner','admin','dispatcher','finance']),
    'platform operations only', '42501');
  for c in select * from app_private.intervention_candidates() loop
    v_keys := array_append(v_keys, c.source || ':' || c.entity_kind || ':' || c.entity_id);
    insert into public.interventions (source, entity_kind, entity_id, dedupe_key, severity, summary, business_impact, owner_role,
      recommended_response, recovery_action, recovery_roles, due_at, detail)
    values (c.source, c.entity_kind, c.entity_id, c.source || ':' || c.entity_kind || ':' || c.entity_id, c.severity, c.summary, c.business_impact,
      c.owner_role, c.recommended_response, c.recovery_action, c.recovery_roles, now() + make_interval(mins => c.sla_minutes), c.detail)
    on conflict (dedupe_key) where status <> 'resolved'
    do update set last_seen_at = now(), detail = excluded.detail, severity = excluded.severity, summary = excluded.summary
    returning id, (xmax = 0) into v_id, v_new;
    if v_new then
      perform app_private.intervention_event(v_id, 'opened', null, jsonb_build_object('severity', c.severity));
      if c.severity in ('critical','high') then          -- push-worthy only; lower severities live in the queue and its history
        perform app_private.emit('intervention.opened', app_private.platform_org_id(), v_id::text,
          jsonb_build_object('source', c.source, 'severity', c.severity, 'entity', c.entity_kind || ':' || c.entity_id));
      end if;
      v_opened := v_opened + 1;
    end if;
  end loop;
  for r in update public.interventions set status = 'resolved', resolved_at = now(), resolution = 'condition cleared (automatic)'
            where status <> 'resolved' and not (dedupe_key = any(v_keys)) returning * loop
    perform app_private.intervention_event(r.id, 'auto_resolved', 'condition cleared');
    v_resolved := v_resolved + 1;
  end loop;
  -- Overdue: escalate once. With a backup operator recorded, hand over to them; otherwise say plainly that nobody is staffed.
  if v_backup is not null and v_backup <> 'null'::jsonb then v_backup_user := (v_backup #>> '{}')::uuid; end if;
  for r in update public.interventions i set status = 'escalated', escalated_at = now(),
              assigned_to = coalesce(v_backup_user, i.assigned_to),
              escalation = case when v_backup_user is not null then 'deadline passed: handed to the backup operator'
                                else 'deadline passed: no backup operator is staffed; founder action required' end
            where i.status in ('open','acknowledged') and i.due_at < now() returning * loop
    perform app_private.intervention_event(r.id, 'escalated', r.escalation, jsonb_build_object('assigned_to', r.assigned_to));
    perform app_private.emit('intervention.escalated', app_private.platform_org_id(), r.id::text,
      jsonb_build_object('severity', r.severity, 'backup_operator', v_backup_user is not null));
    v_escalated := v_escalated + 1;
  end loop;
  return jsonb_build_object('opened', v_opened, 'auto_resolved', v_resolved, 'escalated', v_escalated,
    'active', (select count(*) from public.interventions where status <> 'resolved'));
end; $$;
revoke all on function public.refresh_interventions() from public, anon;
grant execute on function public.refresh_interventions() to authenticated, service_role;

create or replace function app_private.intervention_actor(p_id uuid, p_extra text[] default '{}') returns public.interventions
language plpgsql security definer set search_path = '' as $$
declare r public.interventions;
begin
  select * into r from public.interventions where id = p_id for update;
  perform app_private.require(found, 'intervention not found', 'P0002');
  perform app_private.require(app_private.is_platform_role(r.recovery_roles || p_extra) or r.assigned_to = (select auth.uid()),
    'not authorized for this intervention', '42501');
  return r;
end; $$;
revoke all on function app_private.intervention_actor(uuid, text[]) from public;

create or replace function public.acknowledge_intervention(p_id uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.interventions := app_private.intervention_actor(p_id, array['owner','admin']);
begin
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 3, 'note required', '22023');
  perform app_private.require(r.status in ('open','escalated'), 'intervention is not open', '22023');
  update public.interventions set status = 'acknowledged', assigned_to = coalesce(assigned_to, (select auth.uid())) where id = p_id;
  perform app_private.intervention_event(p_id, 'acknowledged', trim(p_note));
  perform app_private.audit(app_private.platform_org_id(), 'intervention.acknowledged', 'intervention', p_id::text, null, jsonb_build_object('note', trim(p_note)));
end; $$;

create or replace function public.assign_intervention(p_id uuid, p_user uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.interventions;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'owner or admin only', '42501');
  select * into r from public.interventions where id = p_id and status <> 'resolved' for update;
  perform app_private.require(found, 'intervention not found', 'P0002');
  perform app_private.require(exists (select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where o.kind = 'platform' and m.user_id = p_user and m.status = 'active' and m.role = any(r.recovery_roles || array['owner','admin'])),
    'assignee must hold a recovery role', '22023');
  update public.interventions set assigned_to = p_user where id = p_id;
  perform app_private.intervention_event(p_id, 'assigned', trim(coalesce(p_note, '')), jsonb_build_object('assigned_to', p_user));
  perform app_private.audit(app_private.platform_org_id(), 'intervention.assigned', 'intervention', p_id::text,
    jsonb_build_object('assigned_to', r.assigned_to), jsonb_build_object('assigned_to', p_user));
end; $$;

-- A person may close an item; if the condition still holds, the next refresh opens a new one (history keeps both).
create or replace function public.resolve_intervention(p_id uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare r public.interventions := app_private.intervention_actor(p_id, array['owner','admin']);
begin
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 5, 'resolution note required', '22023');
  perform app_private.require(r.status <> 'resolved', 'already resolved', '22023');
  update public.interventions set status = 'resolved', resolved_at = now(), resolved_by = (select auth.uid()), resolution = trim(p_note) where id = p_id;
  perform app_private.intervention_event(p_id, 'resolved', trim(p_note));
  perform app_private.audit(app_private.platform_org_id(), 'intervention.resolved', 'intervention', p_id::text,
    jsonb_build_object('status', r.status), jsonb_build_object('status', 'resolved', 'note', trim(p_note)));
end; $$;

create or replace function public.review_sync_conflicts(p_order uuid, p_note text) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'operations only', '42501');
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 5, 'review note required', '22023');
  update public.courier_sync_conflicts set reviewed_at = now() where order_id = p_order and reviewed_at is null;
  get diagnostics n = row_count;
  perform app_private.audit(app_private.platform_org_id(), 'sync_conflicts.reviewed', 'order', p_order::text, null,
    jsonb_build_object('conflicts', n, 'note', trim(p_note)));
  return n;
end; $$;

do $$
declare f text;
begin
  foreach f in array array['public.acknowledge_intervention(uuid,text)', 'public.assign_intervention(uuid,uuid,text)',
    'public.resolve_intervention(uuid,text)', 'public.review_sync_conflicts(uuid,text)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

create or replace view public.intervention_queue with (security_invoker = true) as
  select i.*, (i.due_at < now()) overdue,
         case i.severity when 'critical' then 1 when 'high' then 2 when 'medium' then 3 else 4 end severity_rank
    from public.interventions i where i.status <> 'resolved';
revoke all on public.intervention_queue from anon, authenticated;
grant select on public.intervention_queue to authenticated;
