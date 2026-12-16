-- B83 business continuity (WF24): designation, handover checklist, time-limited delegation, unstaffed intake controls,
-- acknowledgement timeout, expiry and restoration. Synthetic identities only; nothing here means a backup is staffed.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v text); grant all on ids to public;
create function t.wf24(h text) returns text[] language sql security definer as $$
  select array_agg(r.step_key order by r.id) from public.workflow_step_runs r join public.workflow_instances w on w.id = r.instance_id
   where w.definition_code = 'WF24' and w.aggregate_id = h $$;
create function t.wf24_outcome(h text) returns text language sql security definer as $$
  select coalesce(outcome, 'open') from public.workflow_instances where definition_code = 'WF24' and aggregate_id = h order by started_at desc limit 1 $$;
create function t.intake() returns boolean language sql security definer as $$ select coalesce((app_private.setting('intake_restriction')->>'active')::boolean, false) $$;
grant execute on function t.wf24(text), t.wf24_outcome(text), t.intake() to public;

------------------------------------------------------------------ 1. unstaffed: no backup operator
select t.as_service();
select t.ok(app_private.setting('backup_operator_user_id') = 'null'::jsonb, 'B83: nobody is designated by default (no backup operator is staffed)');
select t.ok((select count(*) = 1 from app_private.intervention_candidates() where source = 'continuity' and entity_id = 'unstaffed'), 'B83: the standing unstaffed item remains');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.declare_founder_unavailable(now() + interval '1 day', 'dispatcher tries')$$, 'platform owner only', 'B83: only the founder declares an absence');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.declare_founder_unavailable(now() + interval '20 days', 'too long an absence')$$, 'at most 14 days', 'B83: an absence is time-boxed');
insert into ids values ('h1', public.declare_founder_unavailable(now() + interval '1 day', 'family emergency (synthetic)'));
select t.throws($$select public.declare_founder_unavailable(now() + interval '1 day', 'second declaration')$$, 'already open', 'B83: one open handover at a time');
select t.as_service();
select t.ok((select status = 'unstaffed' and intake_restricted and (pending_snapshot ? 'interventions_open') from public.continuity_handovers where id = (select v::uuid from ids where k = 'h1')),
  'B83: without a backup the handover is unstaffed, with a pending-work snapshot');
select t.ok(t.intake(), 'B83: intake is restricted automatically when unstaffed');
select t.ok(t.wf24((select v from ids where k = 'h1')) = array['founder_unavailable','unstaffed_controls'], 'B83: WF24 records the absence and the unstaffed controls');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B83-BLOCKED'), 'b83-blocked-0001')$$, 'new orders are paused', 'B83: merchant on-demand intake is refused');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.create_customer_order(t.order_payload('B83-BLOCKED-C'), 'b83-blocked-0002')$$, 'new orders are paused', 'B83: customer intake is refused');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('rs', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'B83 committed run',
  t.order_payload() - 'merchant_reference', array[0,1,2,3,4,5,6], '09:00', '11:00', '2027-03-01', '2027-03-31', true));
select t.as_service();
select public.generate_recurring_orders('2027-03-02');
select t.ok((select outcome = 'created' from public.recurring_generation_log where schedule_id = (select v::uuid from ids where k = 'rs') and on_date = '2027-03-02'),
  'B83: committed recurring deliveries continue while intake is restricted');
select t.ok((select severity = 'critical' and owner_role = 'owner' from app_private.intervention_candidates() where source = 'continuity' and entity_kind = 'handover'),
  'B83: an unstaffed absence is a critical founder item');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.restore_founder_operations(%L, 'dispatcher restores')$$, (select v from ids where k = 'h1')), 'platform owner only', 'B83: only the founder restores');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
create temp table r1 as select public.restore_founder_operations((select v::uuid from ids where k = 'h1'), 'back at work (synthetic)') s; grant all on r1 to public;
select t.as_service();
select t.ok(not t.intake(), 'B83: restoring lifts the intake restriction');
select t.ok((select s->>'final_status' = 'unstaffed' and s ? 'after' from r1), 'B83: the restoration summary is recorded');
select t.ok(t.wf24_outcome((select v from ids where k = 'h1')) = 'restored', 'B83: WF24 completes as restored');
select t.ok((select count(*) = 2 from public.audit_events where action in ('intake.restricted','intake.restored')), 'B83: intake changes are audited');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids values ('o-after', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B83-AFTER'), 'b83-after-0001'));
select t.ok((select v is not null from ids where k = 'o-after'), 'B83: intake works again after restoration');

------------------------------------------------------------------ 2. designation
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['intervention_queue'], now() + interval '30 days', 'self designation')$$,
  'platform owner only', 'B83: a dispatcher cannot designate a backup');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f1', array['intervention_queue'], now() + interval '30 days', 'myself as backup')$$,
  'someone other than yourself', 'B83: the founder cannot be their own backup');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000a1', array['intervention_queue'], now() + interval '30 days', 'a merchant owner')$$,
  'platform dispatcher or admin', 'B83: only existing platform staff can be designated');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['intervention_queue'], now() + interval '30 days', 'no second factor yet')$$,
  'second factor', 'B83: the backup must have enrolled MFA');
select t.as_service();
select public.record_identity_event('00000000-0000-0000-0000-0000000000f2', 'mfa_enrolled', 'local', 'aal2');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['approve_payouts'], now() + interval '30 days', 'money powers')$$,
  '', 'B83: finance powers cannot be delegated');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['intervention_queue'], now() + interval '365 days', 'a whole year')$$,
  'at most 180 days', 'B83: a designation is time-limited');
insert into ids values ('d1', public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2',
  array['intervention_queue','support_replies','intake_control'], now() + interval '90 days', 'synthetic backup for the drill'));
select t.as_service();
select t.ok(app_private.setting('backup_operator_user_id') #>> '{}' = '00000000-0000-0000-0000-0000000000f2', 'B83: the B68 setting mirrors the designation');
select t.ok((select count(*) = 0 from app_private.intervention_candidates() where source = 'continuity' and entity_id = 'unstaffed')
  and (select count(*) = 1 from app_private.intervention_candidates() where source = 'continuity' and entity_id = (select v from ids where k = 'd1')),
  'B83: a designated but undrilled backup is still a visible continuity item');
select t.ok((select count(*) = 1 from public.audit_events where action = 'continuity.backup_designated'), 'B83: the designation is audited');

------------------------------------------------------------------ 3. drill handover with the synthetic backup
-- an overdue support request is pending work the backup's role can act on
update app_private.settings set value = '{"normal":1440,"urgent":0}' where key = 'support_sla_minutes';
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids values ('sr', public.open_support_request(null, 'damage_or_loss', 'The flowers arrived broken (synthetic).'));
select t.as_service();
select public.refresh_interventions();
update app_private.settings set value = '{"normal":1440,"urgent":120}' where key = 'support_sla_minutes';
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
insert into ids values ('h2', public.declare_founder_unavailable(now() + interval '2 days', 'handover drill (synthetic)', true));
select t.as_service();
select t.ok((select status = 'awaiting_acknowledgement' and not intake_restricted and ack_due_at > now() from public.continuity_handovers where id = (select v::uuid from ids where k = 'h2')),
  'B83: with a backup designated the handover awaits acknowledgement; intake continues');
select t.ok((select count(*) = 1 and bool_and(status = 'captured' and channel = 'in_app') from public.notifications where dedupe_key = 'continuity:' || (select v from ids where k = 'h2') || ':request'),
  'B83: the backup is told in-app (captured intent, nothing sent externally)');
select t.ok(t.wf24((select v from ids where k = 'h2')) = array['founder_unavailable','backup_notification'], 'B83: WF24 records the notification intent');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws(format($$select public.complete_handover_item(%L, 'read_briefing')$$, (select v from ids where k = 'h2')), 'handover not found', 'B83: only the backup works the checklist');
select t.ok((select count(*) = 0 from public.continuity_handovers), 'B83: others cannot read handovers');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws(format($$select public.acknowledge_handover(%L)$$, (select v from ids where k = 'h2')), 'every checklist item', 'B83: acknowledgement needs the full checklist');
select t.throws(format($$select public.complete_handover_item(%L, 'skip_everything')$$, (select v from ids where k = 'h2')), 'unknown checklist item', 'B83: the checklist is fixed');
select public.complete_handover_item((select v::uuid from ids where k = 'h2'), i, 'done in drill') from unnest(array['read_briefing','review_pending_work','confirm_hard_stops','confirm_escalation']) i;
create temp table a2 as select public.acknowledge_handover((select v::uuid from ids where k = 'h2')) r; grant all on a2 to public;
select t.ok((select (r->>'interventions_assigned')::int >= 1 from a2), 'B83: open work the backup can act on is assigned to them');
select t.as_service();
select t.ok((select assigned_to = '00000000-0000-0000-0000-0000000000f2' from public.interventions where source = 'support' and entity_id = (select v from ids where k = 'sr') and status <> 'resolved'),
  'B83: the overdue support item is the backup''s now');
select t.ok((select count(*) = 0 from public.interventions where status <> 'resolved' and owner_role = 'finance' and assigned_to = '00000000-0000-0000-0000-0000000000f2'),
  'B83: finance items are never handed to the backup (hard stop)');
select t.ok((select count(*) = 3 and bool_and(ended_at is null and expires_at = (select unavailable_until from public.continuity_handovers where id = (select v::uuid from ids where k = 'h2')))
  from public.continuity_delegations where handover_id = (select v::uuid from ids where k = 'h2')), 'B83: delegations are granted for the absence window only');
select t.ok(t.wf24((select v from ids where k = 'h2')) @> array['pending_review','handover'], 'B83: WF24 records the review and the handover');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select public.set_intake_paused(true, 'storm: pausing new bookings (synthetic)');
select t.ok(t.intake(), 'B83: a backup holding intake_control can pause intake');
select public.set_intake_paused(false, 'storm passed (synthetic)');
select t.throws(format($$select public.restore_founder_operations(%L, 'backup restores')$$, (select v from ids where k = 'h2')), 'platform owner only', 'B83: the backup cannot end the handover');
select t.throws($$select public.designate_backup_operator('00000000-0000-0000-0000-0000000000f3', array['intervention_queue'], now() + interval '30 days', 'backup re-designates')$$,
  'platform owner only', 'B83: the backup cannot change designations (no self-escalation)');
select public.respond_support_request((select v::uuid from ids where k = 'sr'), 'A replacement bouquet is on its way (synthetic).');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.set_intake_paused(true, 'merchant tries')$$, 'delegated backup only', 'B83: nobody else controls intake');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
create temp table r2 as select public.restore_founder_operations((select v::uuid from ids where k = 'h2'), 'drill complete (synthetic)') s; grant all on r2 to public;
select t.as_service();
select t.ok((select (s->>'backup_actions')::int >= 3 from r2), 'B83: the summary counts what the backup did');
select t.ok((select count(*) = 0 from public.continuity_delegations where handover_id = (select v::uuid from ids where k = 'h2') and ended_at is null)
  and (select bool_and(end_reason = 'restored') from public.continuity_delegations where handover_id = (select v::uuid from ids where k = 'h2')), 'B83: restoration ends every delegation');
select t.ok((select count(*) = 0 from public.interventions where status <> 'resolved' and assigned_to = '00000000-0000-0000-0000-0000000000f2'), 'B83: assignments return to the founder');
select t.ok((select last_drill_at is not null from public.backup_operator_designations where id = (select v::uuid from ids where k = 'd1')), 'B83: a completed drill is recorded on the designation');
select t.ok((select count(*) = 0 from app_private.intervention_candidates() where source = 'continuity' and entity_kind = 'backup_operator'), 'B83: a drilled designation clears the standing item');
select t.ok(t.wf24_outcome((select v from ids where k = 'h2')) = 'restored', 'B83: the drill completes WF24');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.set_intake_paused(true, 'after the handover')$$, 'delegated backup only', 'B83: delegated access ends with the handover');

------------------------------------------------------------------ 4. acknowledgement timeout and expiry (timer)
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
insert into ids values ('h3', public.declare_founder_unavailable(now() + interval '3 hours', 'unplanned absence (synthetic)'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.continuity_sweep()$$, 'service only', 'B83: only the worker runs the continuity timer');
select t.as_service();
select public.continuity_sweep(now() + interval '30 minutes');
select t.ok((select status = 'awaiting_acknowledgement' from public.continuity_handovers where id = (select v::uuid from ids where k = 'h3')), 'B83: nothing happens before the deadline');
select public.continuity_sweep(now() + interval '61 minutes');
select t.ok((select status = 'unstaffed' and intake_restricted from public.continuity_handovers where id = (select v::uuid from ids where k = 'h3')) and t.intake(),
  'B83: an unacknowledged handover becomes unstaffed and restricts intake');
select t.ok(t.wf24((select v from ids where k = 'h3')) @> array['unstaffed_controls'], 'B83: WF24 records the escalation to unstaffed controls');
select public.continuity_sweep(now() + interval '61 minutes');
select t.ok((select count(*) = 1 from public.audit_events where action = 'continuity.unacknowledged' and entity_id = (select v from ids where k = 'h3')), 'B83: the timeout fires once');
select public.continuity_sweep(now() + interval '4 hours');
select t.ok((select status = 'expired' and expired_at is not null from public.continuity_handovers where id = (select v::uuid from ids where k = 'h3')), 'B83: the absence window expires');
select t.ok(t.intake(), 'B83: expiry does not lift the restriction by itself (restoration is a founder action)');
select t.ok((select severity = 'high' from app_private.intervention_candidates() where source = 'continuity' and entity_kind = 'handover'), 'B83: an expired handover asks the founder to restore');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.restore_founder_operations((select v::uuid from ids where k = 'h3'), 'returned (synthetic)');
select t.as_service();
select t.ok(not t.intake() and t.wf24_outcome((select v from ids where k = 'h3')) = 'restored', 'B83: restored after expiry');

------------------------------------------------------------------ 5. revocation during a handover; designation expiry
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
insert into ids values ('h4', public.declare_founder_unavailable(now() + interval '1 day', 'second drill (synthetic)', true));
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select public.complete_handover_item((select v::uuid from ids where k = 'h4'), i) from unnest(array['read_briefing','review_pending_work','confirm_hard_stops','confirm_escalation']) i;
select public.acknowledge_handover((select v::uuid from ids where k = 'h4'));
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.revoke_backup_operator((select v::uuid from ids where k = 'd1'), 'trust withdrawn (synthetic)');
select t.as_service();
select t.ok((select status = 'unstaffed' from public.continuity_handovers where id = (select v::uuid from ids where k = 'h4')) and t.intake()
  and (select count(*) = 0 from public.continuity_delegations where handover_id = (select v::uuid from ids where k = 'h4') and ended_at is null)
  and app_private.setting('backup_operator_user_id') = 'null'::jsonb, 'B83: revocation ends delegation at once and the operation is unstaffed');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.restore_founder_operations((select v::uuid from ids where k = 'h4'), 'restored after revocation (synthetic)');
insert into ids values ('d2', public.designate_backup_operator('00000000-0000-0000-0000-0000000000f2', array['intervention_queue'], now() + interval '10 days', 'short designation'));
select t.as_service();
select public.continuity_sweep(now() + interval '11 days');
select t.ok((select status = 'expired' from public.backup_operator_designations where id = (select v::uuid from ids where k = 'd2'))
  and app_private.setting('backup_operator_user_id') = 'null'::jsonb, 'B83: a designation expires on its date and the setting clears');
select t.ok((select active_definition_version >= 2 from (select max(version) filter (where status = 'active') active_definition_version from public.workflow_definitions where code = 'WF24') x)
  and (select count(*) = 0 from public.workflow_steps st join public.workflow_definitions d on d.code = st.definition_code and d.version = st.definition_version
        where d.code = 'WF24' and d.status = 'active' and st.automation in ('NOT_IMPLEMENTED','BLOCKED_EXTERNAL')), 'B83: WF24 v2 has no NOT_IMPLEMENTED step');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok(public.continuity_status() is null, 'B83: merchants cannot read continuity status');
