-- B67: recurring-order automation (America/Chicago, DST, pauses, holidays, versions, duplicate prevention, timer).
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
create function t.win(s uuid, d date) returns timestamptz language sql as $$
  select o.window_start from public.recurring_generation_log l join public.delivery_orders o on o.id = l.order_id where l.schedule_id = s and l.on_date = d $$;
create function t.outcome(s uuid, d date) returns text language sql as $$ select outcome from public.recurring_generation_log where schedule_id = s and on_date = d $$;

select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('rs', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'Weekday hospital run',
  t.order_payload() - 'merchant_reference', array[1,2,3,4,5], '09:00', '11:00', '2027-01-01', '2027-12-31', true));
select t.ok((select version = 1 from public.recurring_schedules where id = t.id('rs')), 'B67: a new schedule is version 1');

-- daylight saving: the merchant's 09:00 wall-clock window survives both transitions
select t.as_service();
select public.generate_recurring_orders('2027-03-08'), public.generate_recurring_orders('2027-03-15');
select public.generate_recurring_orders('2027-11-01'), public.generate_recurring_orders('2027-11-08');
select t.ok(t.win(t.id('rs'), '2027-03-08') = '2027-03-08 15:00:00+00', 'B67: before spring-forward 09:00 CST = 15:00 UTC');
select t.ok(t.win(t.id('rs'), '2027-03-15') = '2027-03-15 14:00:00+00', 'B67: after spring-forward 09:00 CDT = 14:00 UTC');
select t.ok(t.win(t.id('rs'), '2027-11-01') = '2027-11-01 14:00:00+00', 'B67: before fall-back 09:00 CDT = 14:00 UTC');
select t.ok(t.win(t.id('rs'), '2027-11-08') = '2027-11-08 15:00:00+00', 'B67: after fall-back 09:00 CST = 15:00 UTC');

-- duplicate prevention: a re-run creates nothing and reports 0
select t.ok(public.generate_recurring_orders('2027-03-08') = 0, 'B67: a re-run for the same date creates nothing');
select t.ok((select count(*) = 1 from public.delivery_orders where recurring_schedule_id = t.id('rs')
               and window_start = '2027-03-08 15:00:00+00'), 'B67: exactly one order per schedule and date');
select t.ok((select count(*) = 1 from public.recurring_generation_log where schedule_id = t.id('rs') and on_date = '2027-03-08'), 'B67: exactly one log row per schedule and date');
select t.ok(public.generate_recurring_orders('2027-03-13') = 0 and t.outcome(t.id('rs'), '2027-03-13') is null, 'B67: a non-scheduled weekday generates nothing');
select t.ok(public.generate_recurring_orders('2026-12-30') = 0 and public.generate_recurring_orders('2028-01-03') = 0, 'B67: dates outside effective and end dates generate nothing');

-- pause window
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.pause_recurring_schedule(t.id('rs'), '2027-04-05', '2027-04-09', 'merchant closed for inventory');
select t.as_service();
select public.generate_recurring_orders('2027-04-06'), public.generate_recurring_orders('2027-04-12');
select t.ok(t.outcome(t.id('rs'), '2027-04-06') = 'skipped_paused', 'B67: a paused date is skipped and recorded');
select t.ok(t.outcome(t.id('rs'), '2027-04-12') = 'created', 'B67: generation resumes after the pause window');
select t.ok(exists (select 1 from public.audit_events where action = 'recurring_schedule.paused' and entity_id = t.id('rs')::text), 'B67: the pause is audited');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.pause_recurring_schedule(%L, '2027-05-03', null, 'not mine')$$, t.id('rs')), 'schedule not found', 'B67: another merchant cannot pause the schedule');

-- holiday overrides: organization-wide and single-schedule
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids values ('ov', public.set_recurring_override('10000000-0000-0000-0000-00000000000a', null, '2027-07-05', 'Independence Day observed'));
select public.set_recurring_override('10000000-0000-0000-0000-00000000000a', t.id('rs'), '2027-07-06', 'hospital loading dock closed');
select t.as_service();
select public.generate_recurring_orders('2027-07-05'), public.generate_recurring_orders('2027-07-06'), public.generate_recurring_orders('2027-07-07');
select t.ok(t.outcome(t.id('rs'), '2027-07-05') = 'skipped_override'
  and (select detail = 'Independence Day observed' from public.recurring_generation_log where schedule_id = t.id('rs') and on_date = '2027-07-05'),
  'B67: an organization-wide holiday skips the date with its reason');
select t.ok(t.outcome(t.id('rs'), '2027-07-06') = 'skipped_override', 'B67: a single-schedule override skips the date');
select t.ok(t.outcome(t.id('rs'), '2027-07-07') = 'created', 'B67: the next day generates normally');

-- contract versioning
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.upsert_recurring_schedule(t.id('rs'), '10000000-0000-0000-0000-00000000000a', 'Weekday hospital run',
  (t.order_payload() - 'merchant_reference') || '{"package_count":3}', array[1,2,3,4,5], '10:00', '12:00', '2027-01-01', '2027-12-31', true);
select t.as_service();
select public.generate_recurring_orders('2027-07-08');
select t.ok((select version = 2 from public.recurring_schedules where id = t.id('rs')), 'B67: a changed recurrence or template bumps the version');
select t.ok((select schedule_version from public.recurring_generation_log where schedule_id = t.id('rs') and on_date = '2027-07-08') = 2
  and (select schedule_version from public.recurring_generation_log where schedule_id = t.id('rs') and on_date = '2027-07-07') = 1,
  'B67: each generated date records the schedule version it used');
select t.ok((select package_count = 3 from public.delivery_orders o join public.recurring_generation_log l on l.order_id = o.id
              where l.schedule_id = t.id('rs') and l.on_date = '2027-07-08'), 'B67: the new version applies to later dates only');

-- failure is recorded and evented, never silent
reset role;
update public.recurring_schedules set created_by = null where id = t.id('rs');     -- fixture: owner account removed
select t.as_service();
select public.generate_recurring_orders('2027-07-09');
select t.ok(t.outcome(t.id('rs'), '2027-07-09') = 'failed', 'B67: a generation failure is logged');
select t.ok(exists (select 1 from app_private.outbox where topic = 'recurring.generation_failed' and aggregate_id = t.id('rs')::text), 'B67: and evented for intervention');
select t.ok((select status = 'waiting' and current_step = 'generation_failed' from public.workflow_instances
              where definition_code = 'WF03' and aggregate_id = t.id('rs')::text), 'B67: the WF03 instance waits on operations (visible in the monitor)');

-- timer: service-only, next local day only
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.generate_due_recurring_orders()$$, '42501', 'B67: clients cannot run the recurring timer');
insert into ids values ('rd', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'Daily bakery',
  t.order_payload() - 'merchant_reference', array[0,1,2,3,4,5,6], '07:00', '08:00', current_date - 1, null, true));
select t.as_service();
select t.ok(public.generate_due_recurring_orders() = 1, 'B67: the timer generates the next local day');
select t.ok(public.generate_due_recurring_orders() = 0, 'B67: a second tick generates nothing');
select t.ok((select on_date = (now() at time zone 'America/Chicago')::date + 1 from public.recurring_generation_log where schedule_id = t.id('rd')),
  'B67: the generated date is tomorrow in America/Chicago (today and past windows are never generated by the timer)');
select t.ok((select automation = 'AUTOMATED_LOCAL' from public.workflow_steps where definition_code = 'WF03' and step_key = 'order_generation'),
  'B67: WF03 generation is classified as automated');

-- cancellation
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.upsert_recurring_schedule(t.id('rd'), '10000000-0000-0000-0000-00000000000a', 'Daily bakery',
  t.order_payload() - 'merchant_reference', array[0,1,2,3,4,5,6], '07:00', '08:00', current_date - 1, null, false);
select t.as_service();
select t.ok(public.generate_recurring_orders(current_date + 3) = 0, 'B67: a cancelled schedule generates nothing');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.recurring_generation_log), 'B67: another merchant cannot see the generation log');
