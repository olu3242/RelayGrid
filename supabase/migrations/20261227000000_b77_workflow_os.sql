-- B77 Workflow OS completion on the B65 engine (no second runtime).
--  * Versioned redefinition: app_private.wf_redefine() publishes version N+1 of a definition, retires N and moves open
--    instances whose current step still exists, all audited. History (step runs) is never rewritten.
--  * L23: WF20 runs on an idempotent America/Chicago business-day scheduler (worker tick): missed days are caught up,
--    DST is handled by local-date arithmetic, concurrent workers are serialized by an advisory lock and the day's primary
--    key, failures retry with backoff and dead-letter into an intervention.
--  * WF20 capacity release: closing a day frees capacity still held by finished routes and expires stale dispatch holds.
--  * L33: WF10 ends at a durable `delivery.settlement_eligible` event emitted the moment a delivery is recorded with its
--    proof. Settlement stays a finance action (WF16, approvals unchanged, no money moves); its monitoring follows the
--    finance cadence (midday and close passes + grace) instead of WF10's 3-hour SLA.

------------------------------------------------------------------------------------------------------------------------
-- versioned redefinition
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.wf_redefine(p_code text, p_sla int, p_entry text[], p_steps jsonb, p_reason text)
returns int language plpgsql security definer set search_path = '' as $$
declare d public.workflow_definitions; v int; s jsonb; n int := 0; v_moved int;
begin
  select * into d from public.workflow_definitions where code = p_code and status = 'active' for update;
  perform app_private.require(found, 'no active definition for ' || p_code, '22023');
  v := d.version + 1;
  update public.workflow_definitions set status = 'retired' where code = p_code and version = d.version;
  insert into public.workflow_definitions (code, version, name, purpose, aggregate_kind, sla_minutes, entry_points)
  values (p_code, v, d.name, d.purpose, d.aggregate_kind, coalesce(p_sla, d.sla_minutes), coalesce(p_entry, d.entry_points));
  for s in select * from jsonb_array_elements(p_steps) loop
    n := n + 1;
    insert into public.workflow_steps (definition_code, definition_version, seq, step_key, name, source, match_value, kind, automation,
                                       starts, terminal_status, owner_role, waits_for, outcome, note, advances)
    values (p_code, v, n, s->>0, s->>1, s->>2, s->>3, s->>4, s->>5, coalesce(s->>6, '') like '%S%',
            case when coalesce(s->>6, '') like '%T%' then 'completed' when coalesce(s->>6, '') like '%X%' then 'cancelled' end,
            s->>7, s->>8, s->>9, s->>10,
            not (coalesce(s->>6, '') like '%P%' or (s->>4 = 'event' and s->>8 is null and coalesce(s->>6, '') !~ '[STX]')));
  end loop;
  -- open instances continue on the new version when their position still exists in it; others finish on the old one
  update public.workflow_instances i set definition_version = v
   where i.definition_code = p_code and i.definition_version = d.version and i.terminal_status is null
     and (i.current_step is null or exists (select 1 from public.workflow_steps st
           where st.definition_code = p_code and st.definition_version = v and st.step_key = i.current_step));
  get diagnostics v_moved = row_count;
  perform app_private.audit(app_private.platform_org_id(), 'workflow.redefined', 'workflow_definition', p_code,
    jsonb_build_object('version', d.version), jsonb_build_object('version', v, 'reason', p_reason, 'open_instances_moved', v_moved));
  return v;
end; $$;
revoke all on function app_private.wf_redefine(text, int, text[], jsonb, text) from public;

------------------------------------------------------------------------------------------------------------------------
-- L33: WF10 ends at a durable settlement-eligible event; settlement monitoring follows the finance cadence
------------------------------------------------------------------------------------------------------------------------
insert into app_private.settings (key, value) values
  ('finance_settlement_cadence', '{"timezone":"America/Chicago","passes":["12:00","18:00"],"grace_minutes":120}')
on conflict (key) do nothing;

-- When an eligible delivery is due to be settled: the first finance pass at or after eligibility, plus grace.
create or replace function app_private.settlement_due_at(p_eligible timestamptz) returns timestamptz
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := coalesce(app_private.setting('finance_settlement_cadence'), '{}'); tz text := coalesce(c->>'timezone', 'America/Chicago');
        v_local timestamp := p_eligible at time zone tz; v_pass timestamp; p text; d int;
begin
  for d in 0..1 loop
    for p in select x from jsonb_array_elements_text(coalesce(c->'passes', '["18:00"]')) x order by x loop
      v_pass := (v_local::date + d) + p::time;
      if v_pass >= v_local then
        return (v_pass at time zone tz) + make_interval(mins => coalesce((c->>'grace_minutes')::int, 120));
      end if;
    end loop;
  end loop;
  return p_eligible + interval '1 day';
end; $$;
revoke all on function app_private.settlement_due_at(timestamptz) from public;

create or replace function app_private.on_delivered_settlement_eligible() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_o public.delivery_orders; v_proof jsonb;
begin
  select * into v_o from public.delivery_orders where id = new.order_id;
  select coalesce(jsonb_agg(distinct c.kind), '[]') into v_proof from public.custody_events c
   where c.order_id = new.order_id and c.kind in ('delivery_photo','signature','pin_verified','recipient_confirmed');
  perform app_private.emit('delivery.settlement_eligible', v_o.organization_id, new.order_id::text, jsonb_build_object(
    'delivered_at', new.created_at, 'proof', v_proof, 'settlement_due_at', app_private.settlement_due_at(new.created_at),
    'quoted_price_cents', v_o.quoted_price_cents, 'note', 'eligible for finance settlement; nothing is settled or paid automatically'));
  return null;
end; $$;
-- named to fire after order_events_workflow (alphabetical), so WF10's completion step is recorded first
create trigger order_events_zz_settlement_eligible after insert on public.order_events
  for each row when (new.to_status = 'delivered') execute function app_private.on_delivered_settlement_eligible();

select app_private.wf_redefine('WF10', 180, array['transition_order','record_custody_event','issue_delivery_pin','verify_delivery_pin'], $j$[
  ["arrival","Arrived at drop-off","order","arrived_dropoff","state","ASSISTED","S","courier"],
  ["recipient_verification","Recipient PIN verified","custody","pin_verified","state","ASSISTED",null,"courier",null,null,"conditional: only when the order's proof policy issues a PIN"],
  ["recipient_confirmed","Recipient confirmed","custody","recipient_confirmed","state","ASSISTED",null,"courier"],
  ["proof","Proof of delivery","custody","delivery_photo","state","ASSISTED",null,"courier"],
  ["completion","Delivered","order","delivered","state","ASSISTED",null,"courier"],
  ["settlement_eligible","Settlement-eligible event (durable)","event","delivery.settlement_eligible","event","AUTOMATED_LOCAL","T","system",null,"eligible","emitted with the delivered record; finance settles on its cadence (WF16)"]]$j$,
  'B77/L33: delivery completion ends at verified proof; settlement is WF16 on the finance cadence');

select app_private.wf_redefine('WF16', null, null, $j$[
  ["completed","Delivery completed","order","delivered","state","ASSISTED","S","courier"],
  ["eligible","Settlement-eligible (finance cadence starts)","event","delivery.settlement_eligible","event","AUTOMATED_LOCAL",null,"finance",null,null,"due at the next finance pass + grace (finance_settlement_cadence)"],
  ["contract","Applicable contract",null,null,"state","AUTOMATED_LOCAL",null,null,null,null,"agreement terms applied at quote"],
  ["charges","Revenue recognized and receivable posted","order","settlement_pending","state","ASSISTED","T","finance",null,"charged","finance action (settle_order); never automatic"],
  ["invoice","Invoice",null,null,"state","NOT_IMPLEMENTED",null,"finance",null,null,"statements are computed on request; no invoice document is issued (B80)"],
  ["reconciliation","Reconciliation",null,null,"state","AUTOMATED_LOCAL",null,"finance",null,null,"settlement batch reconciliation (WF17) and daily close (WF20)"]]$j$,
  'B77/L33: settlement eligibility recorded at delivery; overdue monitoring on the finance cadence');

------------------------------------------------------------------------------------------------------------------------
-- WF20 capacity release
------------------------------------------------------------------------------------------------------------------------
create or replace function app_private.release_day_capacity(p_day date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_res int; v_holds int; v_lapsed int; v_to timestamptz := ((p_day + 1)::timestamp at time zone 'America/Chicago');
        v_from timestamptz := (p_day::timestamp at time zone 'America/Chicago'); m jsonb;
begin
  -- capacity still reserved ahead for routes that are finished: truncate to now (history keeps the elapsed part)
  with t as (
    update public.capacity_reservations c set during = tstzrange(lower(c.during), greatest(lower(c.during) + interval '1 minute', now()))
      from public.routes r where r.id = c.route_id and r.status in ('completed','cancelled') and upper(c.during) > now() and lower(c.during) < now()
    returning 1)
  select count(*) into v_res from t;
  with t as (delete from public.capacity_reservations c using public.routes r
              where r.id = c.route_id and r.status in ('completed','cancelled') and lower(c.during) >= now() returning 1)
  select v_res + count(*) into v_res from t;
  select coalesce(public.expire_dispatch_holds(), 0) into v_holds;
  select count(*) into v_lapsed from public.courier_availability a where upper(a.during) > v_from and upper(a.during) <= v_to;
  m := jsonb_build_object('day', p_day, 'reservations_released', v_res, 'holds_expired', v_holds, 'availability_windows_lapsed', v_lapsed);
  perform app_private.emit('capacity.released', app_private.platform_org_id(), p_day::text, m);
  return m;
end; $$;
revoke all on function app_private.release_day_capacity(date) from public;

------------------------------------------------------------------------------------------------------------------------
-- L23: scheduled WF20 close
------------------------------------------------------------------------------------------------------------------------
insert into app_private.settings (key, value) values
  ('day_close_schedule', '{"enabled":true,"timezone":"America/Chicago","local_time":"21:00","catch_up_days":7,"max_attempts":5}')
on conflict (key) do nothing;

-- the close row is append-only, so its source is fixed at insert: the scheduler sets a transaction-local marker
alter table public.operating_day_closes add column source text not null
  default coalesce(nullif(current_setting('app.close_source', true), ''), 'manual') check (source in ('manual','scheduled'));

create table public.scheduled_job_runs (
  job text not null,
  run_key text not null,
  status text not null check (status in ('succeeded','retrying','dead')),
  attempts int not null default 1,
  last_error text,
  next_attempt_at timestamptz,
  detail jsonb not null default '{}',
  first_attempt_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (job, run_key)
);
alter table public.scheduled_job_runs enable row level security;
revoke all on public.scheduled_job_runs from anon, authenticated;
grant select on public.scheduled_job_runs to authenticated;
create policy scheduled_job_runs_read on public.scheduled_job_runs for select to authenticated
  using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));

-- Service-only timer. p_now exists so DST and missed-schedule behaviour can be tested deterministically.
create or replace function public.run_scheduled_day_close(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb := coalesce(app_private.setting('day_close_schedule'), '{}'); tz text := coalesce(c->>'timezone', 'America/Chicago');
        v_local timestamp := p_now at time zone tz; v_today date := (p_now at time zone tz)::date;
        v_last date; v_from date; v_to date; d date; v_closed jsonb := '[]'; v_failed jsonb := '[]'; v_skipped jsonb := '[]';
        j public.scheduled_job_runs; m jsonb; v_max int := coalesce((c->>'max_attempts')::int, 5);
begin
  perform app_private.require((select auth.uid()) is null, 'the close scheduler runs as the service only');
  if not coalesce((c->>'enabled')::boolean, false) then return jsonb_build_object('enabled', false); end if;
  if not pg_try_advisory_xact_lock(hashtext('relaygrid:wf20:day_close')) then
    return jsonb_build_object('enabled', true, 'skipped', 'another worker holds the close lock');
  end if;
  v_to := case when v_local::time >= coalesce(c->>'local_time', '21:00')::time then v_today else v_today - 1 end;
  select max(day) into v_last from public.operating_day_closes where day <= v_to;
  v_from := greatest(coalesce(v_last + 1, v_to), v_today - coalesce((c->>'catch_up_days')::int, 7));
  for d in select generate_series(v_from, v_to, interval '1 day')::date loop
    if exists (select 1 from public.operating_day_closes where day = d) then continue; end if;
    select * into j from public.scheduled_job_runs where job = 'wf20_day_close' and run_key = d::text;
    if found and (j.status = 'dead' or (j.status = 'retrying' and j.next_attempt_at > p_now)) then
      v_skipped := v_skipped || to_jsonb(d::text); continue;
    end if;
    begin
      perform set_config('app.close_source', 'scheduled', true);
      m := public.close_operating_day(d);
      perform set_config('app.close_source', '', true);
      insert into public.scheduled_job_runs (job, run_key, status, attempts, detail)
      values ('wf20_day_close', d::text, 'succeeded', 1, jsonb_build_object('reconciled', m->'reconciled',
        'window_hours', extract(epoch from (((d + 1)::timestamp at time zone tz) - (d::timestamp at time zone tz))) / 3600))
      on conflict (job, run_key) do update set status = 'succeeded', attempts = scheduled_job_runs.attempts + 1, last_error = null,
        next_attempt_at = null, detail = excluded.detail, updated_at = now();
      v_closed := v_closed || to_jsonb(d::text);
    exception when others then
      perform set_config('app.close_source', '', true);
      insert into public.scheduled_job_runs (job, run_key, status, attempts, last_error, next_attempt_at)
      values ('wf20_day_close', d::text, case when v_max <= 1 then 'dead' else 'retrying' end, 1, left(sqlerrm, 500), p_now + interval '2 minutes')
      on conflict (job, run_key) do update set attempts = scheduled_job_runs.attempts + 1, last_error = left(sqlerrm, 500),
        status = case when scheduled_job_runs.attempts + 1 >= v_max then 'dead' else 'retrying' end,
        next_attempt_at = p_now + make_interval(mins => least(60, 2 ^ (scheduled_job_runs.attempts + 1))::int), updated_at = now();
      v_failed := v_failed || jsonb_build_object('day', d, 'error', left(sqlerrm, 200));
    end;
  end loop;
  return jsonb_build_object('enabled', true, 'local_now', v_local, 'window', jsonb_build_array(v_from, v_to),
    'closed', v_closed, 'failed', v_failed, 'skipped', v_skipped);
end; $$;
revoke all on function public.run_scheduled_day_close(timestamptz) from public, anon, authenticated;
grant execute on function public.run_scheduled_day_close(timestamptz) to service_role;

-- WF20 capacity release runs once per closed day, whichever path (operator or scheduler) closed it
create or replace function app_private.on_day_closed_release() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.release_day_capacity(new.day);
  return null;
end; $$;
-- named to fire after operating_day_closes_workflow (alphabetical), so WF20 has started when capacity.released is signalled
create trigger operating_day_closes_zz_release after insert on public.operating_day_closes
  for each row execute function app_private.on_day_closed_release();

select app_private.wf_redefine('WF20', 120, array['close_operating_day','run_scheduled_day_close (worker tick)'], $j$[
  ["close","Day closed (outbox, ledger and KPI aggregation)","day","closed","state","AUTOMATED_LOCAL","S","ops",null,null,"scheduled at 21:00 America/Chicago by the worker (L23); operations may close earlier"],
  ["capacity_release","Capacity release","event","capacity.released","event","AUTOMATED_LOCAL",null,"ops",null,null,"finished routes' reserved capacity and stale holds released"],
  ["briefing","SAGE founder briefing","event","operations.day_closed","event","AUTOMATED_LOCAL","T","hq",null,"briefed"],
  ["difference","FINN reconciliation case","event","finance.reconciliation_difference","event","AUTOMATED_LOCAL",null,"finance","Finance resolves the reconciliation difference"]]$j$,
  'B77/L23: WF20 runs on the America/Chicago business-day scheduler; capacity release implemented');

------------------------------------------------------------------------------------------------------------------------
-- intervention sources: overdue settlement (finance cadence) and a dead-lettered scheduled close
------------------------------------------------------------------------------------------------------------------------
alter function app_private.intervention_candidates() rename to intervention_candidates_b68;

create or replace function app_private.intervention_candidates()
returns table (source text, entity_kind text, entity_id text, severity text, summary text, business_impact text, owner_role text,
               recommended_response text, recovery_action text, recovery_roles text[], sla_minutes int, detail jsonb)
language sql stable security definer set search_path = '' as $$
  select * from app_private.intervention_candidates_b68()
  union all
  -- delivered and eligible, past the next finance pass + grace, still not settled (genuine overdue only)
  select 'settlement', 'order', o.id::text, 'medium', 'Delivered order not settled by its finance pass',
         'Revenue is not recognized and the courier accrual is not posted for completed work', 'finance',
         'Settle the order (or record why it is held: dispute, custody exception)', 'settle_order', array['owner','finance'], 240,
         jsonb_build_object('delivered_at', e.created_at, 'settlement_due_at', app_private.settlement_due_at(e.created_at))
    from public.delivery_orders o
    join lateral (select max(x.created_at) created_at from public.order_events x where x.order_id = o.id and x.to_status = 'delivered') e on true
   where o.status = 'delivered' and e.created_at is not null and app_private.settlement_due_at(e.created_at) < now()
  union all
  select 'scheduler', 'scheduled_job', j.job || ':' || j.run_key, 'high', format('Scheduled %s failed for %s', j.job, j.run_key),
         'The operating day was not closed: no briefing, reconciliation or capacity release for that day', 'admin',
         'Read the error, fix the cause, then close the day from operations', 'manual:RUNBOOKS#day-close', array['owner','admin','dispatcher'], 120,
         jsonb_build_object('attempts', j.attempts, 'last_error', j.last_error)
    from public.scheduled_job_runs j where j.status = 'dead' and j.job = 'wf20_day_close'
     and not exists (select 1 from public.operating_day_closes c where c.day = j.run_key::date)   -- clears once a person closes it
$$;
revoke all on function app_private.intervention_candidates() from public;
revoke all on function app_private.intervention_candidates_b68() from public;
