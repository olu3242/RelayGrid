-- B83 business continuity (WF24, L16/L25): founder-unavailability handling without assuming anybody is staffed.
--   * backup operator designation: an existing platform dispatcher/admin with MFA, time-limited, revocable, audited.
--     The B68 setting `backup_operator_user_id` mirrors the active designation and is written only here.
--   * handover: the founder declares a time-boxed absence; pending work is snapshotted; the backup is told in-app
--     (captured intent) and must complete a checklist and acknowledge within `continuity_ack_minutes`.
--   * delegated responsibilities are time-limited rows. They route ownership (open interventions are assigned to the
--     backup) and never widen database permissions beyond the backup's own platform role. The one founder control a
--     backup may exercise while delegated is `intake_control`. Finance, pricing, payouts, courier pay, permissions and
--     readiness remain founder-only (hard stops; enforced by the existing role checks).
--   * unstaffed: no designated backup, or no acknowledgement in time -> new on-demand intake is restricted
--     automatically (recurring commitments, returns and operations-entered orders continue) and a critical
--     continuity intervention is opened.
--   * expiry: at the end of the window delegations expire and assignments return to the founder; restoration is an
--     explicit founder action that lifts the restriction and records a summary of what happened meanwhile.
-- Nothing here claims a backup operator is staffed. Tests use synthetic identities only.

insert into app_private.settings (key, value) values
  ('continuity_ack_minutes', '60'),
  ('intake_restriction', '{"active":false}')
on conflict (key) do nothing;

-- intervention source 'continuity' exists since B68; no check change needed.

------------------------------------------------------------------------------------------------------------------------
-- 1. Designation
create table public.backup_operator_designations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  designated_by uuid not null references auth.users(id),
  responsibilities text[] not null check (cardinality(responsibilities) between 1 and 5
    and responsibilities <@ array['intervention_queue','support_replies','dispatch_planning','exception_handling','intake_control']),
  reason text not null check (length(reason) between 5 and 500),
  valid_from timestamptz not null default now(),
  valid_until timestamptz not null,
  status text not null default 'active' check (status in ('active','expired','revoked')),
  last_drill_at timestamptz,
  revoked_at timestamptz, revoked_by uuid references auth.users(id), revoke_reason text,
  created_at timestamptz not null default now(),
  check (valid_until > valid_from and valid_until <= valid_from + interval '180 days'),
  check (user_id <> designated_by)
);
create unique index backup_operator_one_active on public.backup_operator_designations ((true)) where status = 'active';
create index backup_operator_designations_user_idx on public.backup_operator_designations (user_id);
create index backup_operator_designations_by_idx on public.backup_operator_designations (designated_by);
create index backup_operator_designations_revoked_by_idx on public.backup_operator_designations (revoked_by);

------------------------------------------------------------------------------------------------------------------------
-- 2. Handover and delegations
create table public.continuity_handovers (
  id uuid primary key default gen_random_uuid(),
  designation_id uuid references public.backup_operator_designations(id),
  backup_user_id uuid references auth.users(id),
  declared_by uuid not null references auth.users(id),
  reason text not null check (length(reason) between 5 and 500),
  drill boolean not null default false,
  unavailable_from timestamptz not null default now(),
  unavailable_until timestamptz not null,
  status text not null check (status in ('awaiting_acknowledgement','active','unstaffed','expired','restored')),
  ack_due_at timestamptz,
  acknowledged_at timestamptz,
  checklist jsonb not null default '{}' check (jsonb_typeof(checklist) = 'object'),
  pending_snapshot jsonb not null default '{}',
  intake_restricted boolean not null default false,
  expired_at timestamptz,
  restored_at timestamptz, restored_by uuid references auth.users(id), restore_note text, summary jsonb,
  created_at timestamptz not null default now(),
  check (unavailable_until > unavailable_from and unavailable_until <= unavailable_from + interval '14 days'),
  check ((status = 'awaiting_acknowledgement') <= (backup_user_id is not null and ack_due_at is not null))
);
create unique index continuity_one_open on public.continuity_handovers ((true)) where status in ('awaiting_acknowledgement','active','unstaffed','expired');
create index continuity_handovers_designation_idx on public.continuity_handovers (designation_id);
create index continuity_handovers_backup_idx on public.continuity_handovers (backup_user_id);
create index continuity_handovers_declared_by_idx on public.continuity_handovers (declared_by);
create index continuity_handovers_restored_by_idx on public.continuity_handovers (restored_by);

create table public.continuity_delegations (
  id bigint generated always as identity primary key,
  handover_id uuid not null references public.continuity_handovers(id),
  user_id uuid not null references auth.users(id),
  responsibility text not null check (responsibility in ('intervention_queue','support_replies','dispatch_planning','exception_handling','intake_control')),
  granted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  end_reason text check (end_reason in ('expired','restored','revoked')),
  unique (handover_id, responsibility)
);
create index continuity_delegations_user_idx on public.continuity_delegations (user_id) where ended_at is null;

alter table public.backup_operator_designations enable row level security;
alter table public.continuity_handovers enable row level security;
alter table public.continuity_delegations enable row level security;
revoke all on public.backup_operator_designations, public.continuity_handovers, public.continuity_delegations from public, anon, authenticated;
grant select on public.backup_operator_designations, public.continuity_handovers, public.continuity_delegations to authenticated;
create policy backup_operator_designations_read on public.backup_operator_designations for select to authenticated
  using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));
create policy continuity_handovers_read on public.continuity_handovers for select to authenticated
  using (backup_user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));
create policy continuity_delegations_read on public.continuity_delegations for select to authenticated
  using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));

------------------------------------------------------------------------------------------------------------------------
-- 3. Helpers
create or replace function app_private.has_delegation(p_user uuid, p_responsibility text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.continuity_delegations d join public.continuity_handovers h on h.id = d.handover_id
                  where d.user_id = p_user and d.responsibility = p_responsibility and d.ended_at is null and d.expires_at > now()
                    and h.status = 'active');
$$;

create or replace function app_private.pending_work_snapshot() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'taken_at', now(),
    'interventions_open', (select count(*) from public.interventions where status <> 'resolved'),
    'interventions_high_or_critical', (select count(*) from public.interventions where status <> 'resolved' and severity in ('critical','high')),
    'interventions_finance', (select count(*) from public.interventions where status <> 'resolved' and owner_role = 'finance'),
    'workflows_waiting', (select count(*) from public.workflow_instances where terminal_status is null and waiting_for is not null),
    'support_open', (select count(*) from public.support_requests where status = 'open'),
    'exceptions_open', (select count(*) from public.exceptions where status in ('open','acknowledged')),
    'orders_ready_unrouted', (select count(*) from public.delivery_orders where status = 'ready_for_pickup' and route_id is null),
    'offers_open', (select count(*) from public.route_offers where status = 'open'),
    'payouts_awaiting_approval', (select count(*) from public.payout_instructions where status in ('ELIGIBLE','HELD')));
$$;

create or replace function app_private.set_intake_restriction(p_active boolean, p_reason text, p_set_by text, p_handover uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update app_private.settings set value = case when p_active
      then jsonb_build_object('active', true, 'reason', p_reason, 'since', now(), 'set_by', p_set_by, 'handover_id', p_handover)
      else jsonb_build_object('active', false, 'lifted_at', now(), 'lifted_by', p_set_by) end
   where key = 'intake_restriction';
  perform app_private.audit(app_private.platform_org_id(), case when p_active then 'intake.restricted' else 'intake.restored' end,
    'setting', 'intake_restriction', null, jsonb_build_object('reason', p_reason, 'by', p_set_by, 'handover_id', p_handover));
end; $$;

-- assignments return to the founder (unassigned) when delegation ends
create or replace function app_private.end_delegations(p_handover uuid, p_reason text) returns int
language plpgsql security definer set search_path = '' as $$
declare h public.continuity_handovers; n int;
begin
  select * into h from public.continuity_handovers where id = p_handover;
  update public.continuity_delegations set ended_at = now(), end_reason = p_reason where handover_id = p_handover and ended_at is null;
  get diagnostics n = row_count;
  if h.backup_user_id is not null then
    with r as (update public.interventions set assigned_to = null
                where status <> 'resolved' and assigned_to = h.backup_user_id returning id)
    insert into public.intervention_events (intervention_id, actor_id, action, note, detail)
    select id, (select auth.uid()), 'assigned', 'delegation ended (' || p_reason || '): returned to the founder', jsonb_build_object('handover_id', p_handover) from r;
  end if;
  return n;
end; $$;

------------------------------------------------------------------------------------------------------------------------
-- 4. Order intake restriction (new on-demand intake only)
create or replace function app_private.enforce_intake_restriction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v jsonb := app_private.setting('intake_restriction');
begin
  if coalesce((v->>'active')::boolean, false) and new.source not in ('recurring','ops') and new.return_of_order_id is null then
    raise exception 'new orders are paused while operations are unstaffed (%); scheduled and recurring deliveries continue', coalesce(v->>'reason', 'continuity')
      using errcode = '55000';
  end if;
  return new;
end; $$;
create trigger delivery_orders_intake_restriction before insert on public.delivery_orders
  for each row execute function app_private.enforce_intake_restriction();

------------------------------------------------------------------------------------------------------------------------
-- 5. Commands
create or replace function public.designate_backup_operator(p_user uuid, p_responsibilities text[], p_until timestamptz, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_id uuid; v_old public.backup_operator_designations;
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner']), 'platform owner only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_user is not null and p_user <> v_uid, 'designate someone other than yourself', '22023');
  perform app_private.require(exists (select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
     where o.kind = 'platform' and m.user_id = p_user and m.status = 'active' and m.role in ('dispatcher','admin')),
    'the backup must already be an active platform dispatcher or admin', '22023');
  perform app_private.require(exists (select 1 from public.identity_events where user_id = p_user and event = 'mfa_enrolled'),
    'the backup must have enrolled a second factor', '22023');
  perform app_private.require(p_until > now() and p_until <= now() + interval '180 days', 'a designation lasts at most 180 days', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a reason is required', '22023');
  perform app_private.require(not exists (select 1 from public.continuity_handovers where status in ('awaiting_acknowledgement','active')),
    'a handover is in progress; restore operations first', '55000');
  update public.backup_operator_designations set status = 'revoked', revoked_at = now(), revoked_by = v_uid, revoke_reason = 'superseded'
   where status = 'active' returning * into v_old;
  insert into public.backup_operator_designations (user_id, designated_by, responsibilities, reason, valid_until)
  values (p_user, v_uid, (select array_agg(distinct r order by r) from unnest(p_responsibilities) r), trim(p_reason), p_until) returning id into v_id;
  update app_private.settings set value = to_jsonb(p_user::text) where key = 'backup_operator_user_id';
  perform app_private.audit(app_private.platform_org_id(), 'continuity.backup_designated', 'backup_operator_designation', v_id::text,
    case when v_old.id is not null then jsonb_build_object('superseded', v_old.id, 'user_id', v_old.user_id) end,
    jsonb_build_object('user_id', p_user, 'responsibilities', p_responsibilities, 'valid_until', p_until));
  return v_id;
end; $$;

create or replace function public.revoke_backup_operator(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); d public.backup_operator_designations; h public.continuity_handovers;
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner']), 'platform owner only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a reason is required', '22023');
  update public.backup_operator_designations set status = 'revoked', revoked_at = now(), revoked_by = v_uid, revoke_reason = trim(p_reason)
   where id = p_id and status = 'active' returning * into d;
  perform app_private.require(d.id is not null, 'active designation not found', 'P0002');
  update app_private.settings set value = 'null'::jsonb where key = 'backup_operator_user_id';
  -- an open handover to this backup loses its delegations immediately
  for h in select * from public.continuity_handovers where designation_id = p_id and status in ('awaiting_acknowledgement','active') loop
    perform app_private.end_delegations(h.id, 'revoked');
    update public.continuity_handovers set status = 'unstaffed', intake_restricted = true where id = h.id;
    perform app_private.set_intake_restriction(true, 'backup designation revoked during a handover', 'continuity', h.id);
    perform app_private.wf_signal('continuity', 'unstaffed', h.id::text, app_private.platform_org_id(), null, 'revoke:' || p_id, jsonb_build_object('reason', 'revoked'));
  end loop;
  perform app_private.audit(app_private.platform_org_id(), 'continuity.backup_revoked', 'backup_operator_designation', p_id::text,
    jsonb_build_object('user_id', d.user_id), jsonb_build_object('reason', trim(p_reason)));
end; $$;

create or replace function public.declare_founder_unavailable(p_until timestamptz, p_reason text, p_drill boolean default false) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); d public.backup_operator_designations; v_id uuid; v_ack int := greatest(5, coalesce((app_private.setting('continuity_ack_minutes'))::text::int, 60));
        v_checklist jsonb := jsonb_build_object(
          'read_briefing', jsonb_build_object('label', 'Read the founder briefing and today''s plan', 'done', false),
          'review_pending_work', jsonb_build_object('label', 'Review the pending-work snapshot and the open queue', 'done', false),
          'confirm_hard_stops', jsonb_build_object('label', 'Confirm the hard stops (no money movement, pricing, payouts, permissions, outreach or hosted changes)', 'done', false),
          'confirm_escalation', jsonb_build_object('label', 'Confirm how to reach the founder for a hard stop', 'done', false));
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner']), 'platform owner only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a reason is required', '22023');
  perform app_private.require(p_until > now() and p_until <= now() + interval '14 days', 'an absence is declared for at most 14 days', '22023');
  perform app_private.require(not exists (select 1 from public.continuity_handovers where status in ('awaiting_acknowledgement','active','unstaffed','expired')),
    'a handover is already open', '55000');
  select * into d from public.backup_operator_designations where status = 'active' and valid_until > now();
  insert into public.continuity_handovers (designation_id, backup_user_id, declared_by, reason, drill, unavailable_until, status, ack_due_at, checklist, pending_snapshot,
                                           intake_restricted)
  values (d.id, d.user_id, v_uid, trim(p_reason), coalesce(p_drill, false), p_until,
          case when d.id is null then 'unstaffed' else 'awaiting_acknowledgement' end,
          case when d.id is not null then now() + make_interval(mins => v_ack) end, v_checklist, app_private.pending_work_snapshot(), d.id is null)
  returning id into v_id;
  perform app_private.wf_signal('continuity', 'founder_unavailable', v_id::text, app_private.platform_org_id(), null, 'declare:' || v_id,
    jsonb_build_object('until', p_until, 'drill', coalesce(p_drill, false), 'backup', d.id is not null));
  if d.id is null then
    perform app_private.set_intake_restriction(true, 'founder unavailable and no backup operator is staffed', 'continuity', v_id);
    perform app_private.wf_signal('continuity', 'unstaffed', v_id::text, app_private.platform_org_id(), null, 'unstaffed:' || v_id, '{}');
  else
    perform public.capture_notification(jsonb_build_object('organization_id', app_private.platform_org_id(), 'recipient_user_id', d.user_id,
      'category', 'operational', 'channel', 'in_app', 'template', 'continuity.handover', 'source_topic', 'continuity.handover_requested',
      'subject', 'Handover requested',
      'body', format('RelayGrid: the founder is unavailable until %s. Complete the handover checklist and acknowledge within %s minutes on the operations page.',
                     to_char(p_until at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI'), v_ack),
      'dedupe_key', 'continuity:' || v_id || ':request'));
    perform app_private.wf_signal('continuity', 'backup_notified', v_id::text, app_private.platform_org_id(), null, 'notify:' || v_id, jsonb_build_object('backup', d.user_id));
  end if;
  perform app_private.audit(app_private.platform_org_id(), 'continuity.founder_unavailable', 'continuity_handover', v_id::text, null,
    jsonb_build_object('until', p_until, 'backup_user_id', d.user_id, 'drill', coalesce(p_drill, false), 'reason', trim(p_reason)));
  return v_id;
end; $$;

create or replace function public.complete_handover_item(p_id uuid, p_item text, p_note text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); h public.continuity_handovers;
begin
  select * into h from public.continuity_handovers where id = p_id for update;
  perform app_private.require(found and h.backup_user_id = v_uid and app_private.current_user_active(), 'handover not found', 'P0002');
  perform app_private.require(h.status = 'awaiting_acknowledgement', 'the handover is not awaiting acknowledgement', '55000');
  perform app_private.require(h.checklist ? p_item, 'unknown checklist item', '22023');
  update public.continuity_handovers set checklist = jsonb_set(checklist, array[p_item],
      (checklist -> p_item) || jsonb_build_object('done', true, 'at', now(), 'note', left(nullif(trim(coalesce(p_note, '')), ''), 500)))
   where id = p_id;
  if p_item = 'review_pending_work' then
    perform app_private.wf_signal('continuity', 'pending_reviewed', p_id::text, app_private.platform_org_id(), null, 'review:' || p_id, '{}');
  end if;
end; $$;

create or replace function public.acknowledge_handover(p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); h public.continuity_handovers; d public.backup_operator_designations; v_assigned int;
begin
  select * into h from public.continuity_handovers where id = p_id for update;
  perform app_private.require(found and h.backup_user_id = v_uid and app_private.current_user_active(), 'handover not found', 'P0002');
  perform app_private.assert_privileged_session();
  perform app_private.require(h.status = 'awaiting_acknowledgement', 'the handover is not awaiting acknowledgement', '55000');
  perform app_private.require(h.ack_due_at > now(), 'the acknowledgement window has passed; the founder must declare again', '55000');
  perform app_private.require((select bool_and((v->>'done')::boolean) from jsonb_each(h.checklist) x(k, v)), 'complete every checklist item first', '22023');
  select * into d from public.backup_operator_designations where id = h.designation_id and status = 'active';
  perform app_private.require(found, 'the designation is no longer active', '55000');
  update public.continuity_handovers set status = 'active', acknowledged_at = now() where id = p_id;
  insert into public.continuity_delegations (handover_id, user_id, responsibility, expires_at)
  select p_id, v_uid, r, h.unavailable_until from unnest(d.responsibilities) r;
  -- pending work: open non-finance items the backup's role can act on are assigned to them
  with r as (update public.interventions i set assigned_to = v_uid
              where i.status <> 'resolved' and i.assigned_to is null and i.owner_role <> 'finance'
                and 'intervention_queue' = any(d.responsibilities)
                and exists (select 1 from public.organization_memberships m join public.organizations o on o.id = m.organization_id
                             where o.kind = 'platform' and m.user_id = v_uid and m.status = 'active' and m.role = any(i.recovery_roles))
             returning i.id)
  insert into public.intervention_events (intervention_id, actor_id, action, note, detail)
  select id, v_uid, 'assigned', 'continuity handover acknowledged: handed to the backup operator', jsonb_build_object('handover_id', p_id) from r;
  get diagnostics v_assigned = row_count;
  perform app_private.wf_signal('continuity', 'acknowledged', p_id::text, app_private.platform_org_id(), null, 'ack:' || p_id,
    jsonb_build_object('assigned', v_assigned, 'responsibilities', d.responsibilities));
  perform app_private.audit(app_private.platform_org_id(), 'continuity.handover_acknowledged', 'continuity_handover', p_id::text, null,
    jsonb_build_object('backup_user_id', v_uid, 'responsibilities', d.responsibilities, 'interventions_assigned', v_assigned));
  return jsonb_build_object('responsibilities', d.responsibilities, 'interventions_assigned', v_assigned, 'until', h.unavailable_until);
end; $$;

-- the founder, or a backup holding an active intake_control delegation
create or replace function public.set_intake_paused(p_paused boolean, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_by text;
begin
  perform app_private.require(v_uid is not null and (app_private.is_platform_role(array['owner']) or app_private.has_delegation(v_uid, 'intake_control')),
    'platform owner or delegated backup only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 5, 'a reason is required', '22023');
  v_by := case when app_private.is_platform_role(array['owner']) then 'owner' else 'delegated_backup' end;
  perform app_private.set_intake_restriction(coalesce(p_paused, false), trim(p_reason), v_by,
    (select id from public.continuity_handovers where status in ('active','unstaffed','expired','awaiting_acknowledgement')));
  update public.continuity_handovers set intake_restricted = coalesce(p_paused, false) where status in ('active','unstaffed','expired','awaiting_acknowledgement');
end; $$;

create or replace function public.restore_founder_operations(p_id uuid, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); h public.continuity_handovers; v_summary jsonb; v_lift boolean;
begin
  perform app_private.require(v_uid is not null and app_private.is_platform_role(array['owner']), 'platform owner only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_note, ''))) >= 5, 'a note is required', '22023');
  select * into h from public.continuity_handovers where id = p_id for update;
  perform app_private.require(found and h.status <> 'restored', 'open handover not found', 'P0002');
  perform app_private.end_delegations(p_id, 'restored');
  v_summary := jsonb_build_object(
    'window', jsonb_build_object('from', h.unavailable_from, 'until', h.unavailable_until, 'restored_at', now()),
    'final_status', h.status,
    'backup_actions', (select count(*) from public.audit_events a where h.backup_user_id is not null and a.actor_user_id = h.backup_user_id and a.occurred_at >= h.unavailable_from),
    'interventions_resolved_during', (select count(*) from public.interventions where resolved_at >= h.unavailable_from),
    'interventions_opened_during', (select count(*) from public.interventions where opened_at >= h.unavailable_from),
    'before', h.pending_snapshot, 'after', app_private.pending_work_snapshot());
  v_lift := coalesce((app_private.setting('intake_restriction') ->> 'active')::boolean, false);
  if v_lift then perform app_private.set_intake_restriction(false, 'founder restored operations', 'owner', p_id); end if;
  update public.continuity_handovers set status = 'restored', restored_at = now(), restored_by = v_uid, restore_note = trim(p_note), summary = v_summary,
         intake_restricted = false where id = p_id;
  if h.drill and h.acknowledged_at is not null then
    update public.backup_operator_designations set last_drill_at = now() where id = h.designation_id;
  end if;
  perform app_private.wf_signal('continuity', 'restored', p_id::text, app_private.platform_org_id(), null, 'restore:' || p_id, v_summary - 'before' - 'after');
  perform app_private.audit(app_private.platform_org_id(), 'continuity.restored', 'continuity_handover', p_id::text,
    jsonb_build_object('status', h.status), jsonb_build_object('note', trim(p_note), 'intake_lifted', v_lift));
  return v_summary;
end; $$;

-- worker timer: acknowledgement deadlines, absence end, designation expiry
create or replace function public.continuity_sweep(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare h public.continuity_handovers; v_unstaffed int := 0; v_expired int := 0; v_des int := 0;
begin
  perform app_private.require((select auth.uid()) is null, 'service only', '42501');
  for h in select * from public.continuity_handovers where status = 'awaiting_acknowledgement' and ack_due_at <= p_now for update loop
    update public.continuity_handovers set status = 'unstaffed', intake_restricted = true where id = h.id;
    perform app_private.set_intake_restriction(true, 'the backup operator did not acknowledge the handover in time', 'continuity', h.id);
    perform app_private.wf_signal('continuity', 'unstaffed', h.id::text, app_private.platform_org_id(), null, 'ack-timeout:' || h.id, jsonb_build_object('ack_due_at', h.ack_due_at));
    perform app_private.audit(app_private.platform_org_id(), 'continuity.unacknowledged', 'continuity_handover', h.id::text, null, jsonb_build_object('ack_due_at', h.ack_due_at));
    v_unstaffed := v_unstaffed + 1;
  end loop;
  for h in select * from public.continuity_handovers where status in ('awaiting_acknowledgement','active','unstaffed') and unavailable_until <= p_now for update loop
    perform app_private.end_delegations(h.id, 'expired');
    update public.continuity_handovers set status = 'expired', expired_at = p_now where id = h.id;
    perform app_private.wf_signal('continuity', 'expired', h.id::text, app_private.platform_org_id(), null, 'expire:' || h.id, '{}');
    perform app_private.audit(app_private.platform_org_id(), 'continuity.expired', 'continuity_handover', h.id::text, jsonb_build_object('status', h.status), null);
    v_expired := v_expired + 1;
  end loop;
  with x as (update public.backup_operator_designations set status = 'expired' where status = 'active' and valid_until <= p_now returning id)
  select count(*) into v_des from x;
  if v_des > 0 and not exists (select 1 from public.backup_operator_designations where status = 'active') then
    update app_private.settings set value = 'null'::jsonb where key = 'backup_operator_user_id';
  end if;
  return jsonb_build_object('unstaffed', v_unstaffed, 'expired', v_expired, 'designations_expired', v_des);
end; $$;

create or replace function public.continuity_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when not app_private.is_platform_role(array['owner','admin','dispatcher']) then null else jsonb_build_object(
    'staffed', exists (select 1 from public.backup_operator_designations where status = 'active' and valid_until > now()),
    'designation', (select jsonb_build_object('id', d.id, 'user_id', d.user_id, 'name', p.display_name, 'responsibilities', d.responsibilities,
                                              'valid_until', d.valid_until, 'last_drill_at', d.last_drill_at)
                      from public.backup_operator_designations d left join public.profiles p on p.id = d.user_id where d.status = 'active'),
    'handover', (select to_jsonb(h) - 'summary' from public.continuity_handovers h where h.status <> 'restored' order by created_at desc limit 1),
    'last_restored', (select jsonb_build_object('id', h.id, 'restored_at', h.restored_at, 'summary', h.summary, 'drill', h.drill)
                        from public.continuity_handovers h where h.status = 'restored' order by restored_at desc limit 1),
    'intake', app_private.setting('intake_restriction'),
    'my_delegations', (select coalesce(jsonb_agg(d.responsibility order by d.responsibility), '[]') from public.continuity_delegations d
                        where d.user_id = (select auth.uid()) and d.ended_at is null and d.expires_at > now())) end;
$$;

revoke all on function app_private.has_delegation(uuid, text), app_private.pending_work_snapshot(), app_private.set_intake_restriction(boolean, text, text, uuid),
  app_private.end_delegations(uuid, text), app_private.enforce_intake_restriction() from public;
revoke all on function public.designate_backup_operator(uuid, text[], timestamptz, text), public.revoke_backup_operator(uuid, text),
  public.declare_founder_unavailable(timestamptz, text, boolean), public.complete_handover_item(uuid, text, text), public.acknowledge_handover(uuid),
  public.set_intake_paused(boolean, text), public.restore_founder_operations(uuid, text), public.continuity_sweep(timestamptz), public.continuity_status()
  from public, anon;
grant execute on function public.designate_backup_operator(uuid, text[], timestamptz, text), public.revoke_backup_operator(uuid, text),
  public.declare_founder_unavailable(timestamptz, text, boolean), public.complete_handover_item(uuid, text, text), public.acknowledge_handover(uuid),
  public.set_intake_paused(boolean, text), public.restore_founder_operations(uuid, text), public.continuity_status() to authenticated;
grant execute on function public.continuity_sweep(timestamptz), public.continuity_status() to service_role;

------------------------------------------------------------------------------------------------------------------------
-- 6. WF24 v2
select app_private.wf_redefine('WF24', null, array['declare_founder_unavailable','complete_handover_item','acknowledge_handover','continuity_sweep','restore_founder_operations'], $j$[
  ["founder_unavailable","Founder declares unavailability (time-boxed)","continuity","founder_unavailable","human","ASSISTED","S","hq",null,null,"declare_founder_unavailable snapshots pending work"],
  ["backup_notification","Backup operator notification intent (captured in-app)","continuity","backup_notified","state","AUTOMATED_LOCAL",null,"system","Backup completes the checklist and acknowledges"],
  ["pending_review","Pending work reviewed by the backup","continuity","pending_reviewed","human","ASSISTED",null,"ops"],
  ["handover","Authorized handover acknowledged; delegations granted","continuity","acknowledged","human","ASSISTED",null,"ops",null,null,"needs a real, trained person to be staffed (L16/L25); locally exercised with a synthetic identity"],
  ["unstaffed_controls","Unstaffed: intake restricted automatically","continuity","unstaffed","state","AUTOMATED_LOCAL",null,"system","Founder restores operations (or a backup is designated and the absence re-declared)"],
  ["expired","Absence window ended; delegations expired, assignments returned","continuity","expired","timer","AUTOMATED_LOCAL",null,"system","Founder restores operations"],
  ["restored","Founder restored operations; summary recorded","continuity","restored","human","ASSISTED","T","hq",null,"restored"]]$j$,
  'B83: WF24 founder-unavailability handling: designation, handover checklist, time-limited delegation, unstaffed intake controls, expiry and restoration');

------------------------------------------------------------------------------------------------------------------------
-- 7. Interventions: the standing continuity item now distinguishes unstaffed, designated-not-drilled and open handovers
alter function app_private.intervention_candidates() rename to intervention_candidates_b82;
create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b82() c where not (c.source = 'continuity' and c.entity_kind = 'backup_operator')
  union all
  select 'continuity', 'backup_operator', 'unstaffed', 'low', 'No backup operator is staffed',
         'If the founder is unavailable, new intake is paused and overdue items cannot be handed over (L16/L25)', 'owner',
         'Recruit and train a backup operator, then designate them on the HQ page', 'designate_backup_operator', array['owner'], 10080, '{}'::jsonb
   where not exists (select 1 from public.backup_operator_designations where status = 'active' and valid_until > now())
  union all
  select 'continuity', 'backup_operator', d.id::text, 'low', 'Backup operator designated but not drilled',
         'A handover has never been rehearsed with this person', 'owner',
         'Run a handover drill (declare a short drill absence; the backup acknowledges; restore)', 'declare_founder_unavailable', array['owner'], 10080,
         jsonb_build_object('valid_until', d.valid_until)
    from public.backup_operator_designations d where d.status = 'active' and d.valid_until > now() and d.last_drill_at is null
  union all
  select 'continuity', 'handover', h.id::text,
         case h.status when 'unstaffed' then 'critical' when 'expired' then 'high' else 'medium' end,
         case h.status when 'unstaffed' then 'Founder unavailable and operations are unstaffed: new intake is paused'
                       when 'expired' then 'Absence window ended without restoration: delegations expired'
                       when 'awaiting_acknowledgement' then 'Handover awaiting the backup operator''s acknowledgement'
                       else 'Handover active: the backup operator holds delegated responsibilities' end,
         case h.status when 'unstaffed' then 'Merchants and customers cannot book new on-demand deliveries; overdue work is not handed over'
                       else 'Operations depend on the backup operator until the founder restores' end,
         case when h.status = 'active' then 'dispatcher' else 'owner' end,
         case h.status when 'awaiting_acknowledgement' then 'Backup: complete the checklist and acknowledge on the operations page'
                       when 'active' then 'Backup: work the assigned queue within the hard stops'
                       else 'Founder: restore operations on the HQ page' end,
         case h.status when 'awaiting_acknowledgement' then 'acknowledge_handover' when 'active' then 'manual:BUSINESS-CONTINUITY#backup-operator'
                       else 'restore_founder_operations' end,
         case h.status when 'active' then array['owner','admin','dispatcher'] when 'awaiting_acknowledgement' then array['admin','dispatcher'] else array['owner'] end,
         case h.status when 'unstaffed' then 30 when 'expired' then 60 when 'awaiting_acknowledgement' then 60 else 1440 end,
         jsonb_build_object('status', h.status, 'until', h.unavailable_until, 'backup_user_id', h.backup_user_id, 'drill', h.drill)
    from public.continuity_handovers h where h.status <> 'restored'
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b82() from public;

insert into public.notification_templates (code, version, channel, category, subject, body, urgent) values
  ('continuity.handover', 1, 'in_app', 'operational', 'Handover requested',
   'RelayGrid: the founder is unavailable until {{until}}. Complete the handover checklist and acknowledge on the operations page.', true)
on conflict do nothing;
