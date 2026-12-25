-- B68: founder-facing intervention queue (detection without the worker, ownership, deadlines, escalation, history).
\ir _helpers.sql
\ir _fixtures.sql
create function t.iv(p_source text, p_entity text default null) returns public.interventions language sql security definer set search_path = '' as $$
  select * from public.interventions where source = p_source and (p_entity is null or entity_id = p_entity) order by opened_at desc, id limit 1 $$;
grant execute on function t.iv(text, text) to public;
create temp table dl (k text primary key, v text); grant all on dl to public;

-- a stopped (never started) worker is detected by a staff refresh, without any worker running
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.ok((public.refresh_interventions()->>'opened')::int >= 2, 'B68: finance can refresh the queue and items open');
select t.ok((select severity = 'critical' and owner_role = 'admin' and recovery_action like 'manual:%' and due_at > now()
  and business_impact <> '' and recommended_response <> '' from t.iv('worker')), 'B68: no heartbeat opens a critical worker item with owner, impact, response, action and deadline');
select t.ok((select status = 'open' from t.iv('continuity')), 'B68: an unstaffed backup operator is an explicit open item, never assumed');
select t.ok((select count(*) = 1 from public.intervention_events e join public.interventions i on i.id = e.intervention_id
  where i.source = 'worker' and e.action = 'opened'), 'B68: opening is recorded in the history');
select t.ok((public.refresh_interventions()->>'opened')::int = 0, 'B68: refresh is idempotent (no duplicate items)');

-- anonymous users, customers and merchants see and do nothing
select t.as_user(null);
select t.throws($$select public.refresh_interventions()$$, 'permission denied', 'B68: anon cannot refresh');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.refresh_interventions()$$, 'platform operations only', 'B68: a customer cannot refresh');
select t.ok((select count(*) = 0 from public.interventions), 'B68: a customer reads no interventions');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.intervention_queue), 'B68: a merchant owner reads no interventions');

-- the worker comes back: the item clears by itself, with history
select t.as_service();
select public.worker_heartbeat('b68-worker', 0, 0, 'test');
select public.refresh_interventions();
select t.ok((select status = 'resolved' and resolution like 'condition cleared%' from t.iv('worker')), 'B68: a heartbeat auto-resolves the worker item');
select t.ok((select array_agg(e.action order by e.id) = array['opened','auto_resolved'] from public.intervention_events e
  where e.intervention_id = (t.iv('worker')).id), 'B68: history shows opened then auto_resolved');

-- a dead letter: recovery roles are enforced
select app_private.emit('b68.test', null, 'dl-1', '{}');
update app_private.outbox set status = 'dead', attempts = 8, last_error = 'synthetic failure' where topic = 'b68.test';   -- prerequisite
insert into dl select 'dl-1', id::text from app_private.outbox where aggregate_id = 'dl-1';
select public.refresh_interventions();
select t.ok((select severity = 'high' and recovery_action = 'requeue_dead_letter' and recovery_roles = array['owner','admin'] from t.iv('dead_letter')),
  'B68: a dead letter is a high item whose recovery is requeue_dead_letter (owner/admin)');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) >= 1 from public.intervention_queue where source = 'dead_letter'), 'B68: dispatchers can see the queue');
select t.throws(format($$select public.acknowledge_intervention(%L, 'looking')$$, (t.iv('dead_letter')).id), 'not authorized', 'B68: a dispatcher cannot take a dead-letter item');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws(format($$select public.acknowledge_intervention(%L, '')$$, (t.iv('dead_letter')).id), 'note required', 'B68: acknowledgement needs a note');
select public.acknowledge_intervention((t.iv('dead_letter')).id, 'reading the error');
select t.ok((select status = 'acknowledged' and assigned_to = '00000000-0000-0000-0000-0000000000f1' from t.iv('dead_letter')), 'B68: acknowledging assigns the item to the acknowledger');
select t.throws(format($$select public.assign_intervention(%L, '00000000-0000-0000-0000-0000000000f3', 'hand over')$$, (t.iv('dead_letter')).id),
  'assignee must hold a recovery role', 'B68: items are assigned only to holders of a recovery role');

-- founder unavailable: the deadline passes with no backup operator staffed -> escalated, said plainly
select t.as_service();
update public.interventions set due_at = now() - interval '1 minute' where id = (t.iv('dead_letter')).id;      -- time passes (prerequisite)
select t.ok((public.refresh_interventions()->>'escalated')::int = 1, 'B68: an overdue item escalates once');
select t.ok((select status = 'escalated' and escalation like '%no backup operator is staffed%' from t.iv('dead_letter')),
  'B68: escalation without a backup says nobody is staffed');
select t.ok((select count(*) = 1 from app_private.outbox where topic = 'intervention.escalated' and aggregate_id = (t.iv('dead_letter')).id::text),
  'B68: escalation emits intervention.escalated');
select t.ok((public.refresh_interventions()->>'escalated')::int = 0, 'B68: escalation is not repeated');
-- B69: acknowledging an escalated item that is still overdue must not re-escalate it on the next refresh (once per item)
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.acknowledge_intervention((t.iv('dead_letter')).id, 'founder working the escalation');
select t.as_service();
select t.ok((public.refresh_interventions()->>'escalated')::int = 0 and (select status = 'acknowledged' from t.iv('dead_letter')),
  'B69: an acknowledged overdue item stays acknowledged (escalation is once per item)');
select t.ok((select count(*) = 1 from app_private.outbox where topic = 'intervention.escalated' and aggregate_id = (t.iv('dead_letter')).id::text),
  'B69: still exactly one intervention.escalated event for the item');

-- with a backup operator recorded, overdue items are handed to them
-- B83: a backup is recorded through designate_backup_operator (MFA-enrolled platform dispatcher, founder with aal2); the
-- setting mirrors the designation and is no longer written directly
select public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'mfa_enrolled', 'local', 'aal2');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['intervention_queue'], now() + interval '30 days', 'B68 escalation test');
select t.as_service();
select app_private.emit('b68.test', null, 'dl-2', '{}');
update app_private.outbox set status = 'dead', attempts = 8, last_error = 'second failure' where topic = 'b68.test' and aggregate_id = 'dl-2';
select public.refresh_interventions();
select t.ok((select count(*) = 0 from public.interventions where source = 'continuity' and entity_id = 'unstaffed' and status <> 'resolved')
  and (select count(*) = 1 from public.interventions where source = 'continuity' and entity_kind = 'backup_operator' and summary like '%not drilled%' and status <> 'resolved'),
  'B68/B83: recording a backup operator clears the unstaffed item; an undrilled designation stays visible');
update public.interventions set due_at = now() - interval '1 minute' where source = 'dead_letter' and status = 'open';
select public.refresh_interventions();
select t.ok((select status = 'escalated' and assigned_to = '00000000-0000-0000-0000-0000000000f2' and escalation like '%backup operator%'
  from public.interventions where source = 'dead_letter' and detail->>'last_error' = 'second failure' and status <> 'resolved'),
  'B68: with a backup operator, an overdue item is handed to them');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.acknowledge_intervention((select id from public.interventions where source = 'dead_letter' and detail->>'last_error' = 'second failure' and status <> 'resolved'), 'backup taking it');
select t.ok(true, 'B68: the assigned backup operator can act on an item outside their usual role');

-- a person closes an item while the condition persists: the next refresh opens a new one; history keeps both
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.resolve_intervention((t.iv('dead_letter', (select v from dl where k = 'dl-1'))).id, 'closed too early');
select t.as_service();
select public.refresh_interventions();
select t.ok((select count(*) = 2 from public.interventions where source = 'dead_letter' and entity_id = (select v from dl where k = 'dl-1')),
  'B68: a manually closed item whose condition persists is opened again (no fake resolution)');
select t.ok((select count(*) = 1 from public.audit_events where action = 'intervention.resolved'), 'B68: manual resolution is audited');

-- operating-cost threshold
insert into public.fixed_costs (label, category, monthly_cents) values ('Synthetic software', 'software', 12000);  -- prerequisite
update app_private.settings set value = '10000' where key = 'operating_cost_alert_cents';
select public.refresh_interventions();
select t.ok((select owner_role = 'owner' and (detail->>'fixed_cents')::int >= 12000 from t.iv('operating_cost')), 'B68: monthly cost above the founder threshold opens an owner item');
update app_private.settings set value = '0' where key = 'operating_cost_alert_cents';
select public.refresh_interventions();
select t.ok((select status = 'resolved' from t.iv('operating_cost')), 'B68: with no threshold set, no operating-cost item');

-- history is append-only
select t.throws($$update public.intervention_events set note = 'rewritten'$$, 'append-only', 'B68: intervention history cannot be edited');
select t.throws($$delete from public.intervention_events$$, 'append-only', 'B68: intervention history cannot be deleted');
