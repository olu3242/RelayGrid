-- B39: request correlation reaches the database. The proxy assigns every request an `x-correlation-id`; the server sets it as
-- the transaction-local `app.correlation_id`, and the worker re-establishes an event's id while handling it. Audit events,
-- order events and outbox rows are stamped on insert (an explicitly supplied id is kept), so one id joins a log line, the
-- order history, the audit trail and every downstream worker action. Additive only: one nullable column, three triggers.

alter table public.audit_events add column correlation_id text check (correlation_id is null or length(correlation_id) between 8 and 80);
create index audit_events_correlation_idx on public.audit_events (correlation_id) where correlation_id is not null;

-- Trigger functions are security definer with an empty search_path and read only the transaction-local setting.
create or replace function app_private.stamp_correlation_text() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v text := nullif(current_setting('app.correlation_id', true), '');
begin
  if new.correlation_id is null and v ~ '^[A-Za-z0-9._-]{8,80}$' then new.correlation_id := v; end if;
  return new;
end; $$;

create or replace function app_private.stamp_correlation_uuid() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v text := nullif(current_setting('app.correlation_id', true), '');
begin
  -- order_events and the outbox store uuids; a non-UUID caller id stays in the audit trail and the logs only
  if new.correlation_id is null and v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then new.correlation_id := v::uuid; end if;
  return new;
end; $$;
revoke all on function app_private.stamp_correlation_text(), app_private.stamp_correlation_uuid() from public;

create trigger audit_events_correlation before insert on public.audit_events
  for each row execute function app_private.stamp_correlation_text();
create trigger order_events_correlation before insert on public.order_events
  for each row execute function app_private.stamp_correlation_uuid();
create trigger outbox_correlation before insert on app_private.outbox
  for each row execute function app_private.stamp_correlation_uuid();
