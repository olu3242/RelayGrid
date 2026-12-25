-- B69 seven-day rehearsal finding: D-050 says an overdue intervention escalates once, but the refresh escalated every
-- overdue item that was open or acknowledged. Once the founder acknowledged an escalated item it was escalated again on the
-- next refresh (and emitted intervention.escalated again), so long-running items cycled acknowledge -> escalate all day.
-- Escalation is now recorded once per item (escalated_at); a still-overdue acknowledged item stays acknowledged.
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
            where i.status in ('open','acknowledged') and i.due_at < now() and i.escalated_at is null returning * loop
    perform app_private.intervention_event(r.id, 'escalated', r.escalation, jsonb_build_object('assigned_to', r.assigned_to));
    perform app_private.emit('intervention.escalated', app_private.platform_org_id(), r.id::text,
      jsonb_build_object('severity', r.severity, 'backup_operator', v_backup_user is not null));
    v_escalated := v_escalated + 1;
  end loop;
  return jsonb_build_object('opened', v_opened, 'auto_resolved', v_resolved, 'escalated', v_escalated,
    'active', (select count(*) from public.interventions where status <> 'resolved'));
end; $$;
