-- B36: evidence retention sweep (L15). The purge functions existed (B26) but no worker ran them, and the service deleted
-- bytes before the database re-checked legal hold. Here: a once-per-day claim (several workers never sweep the same day
-- twice), an append-only run record, and an explicit, audited switch that is OFF by default: purging is destructive and the
-- record-retention policy (R24) is unpublished. The service now asks the database first, one object per transaction.

insert into app_private.settings values ('evidence_retention_sweep_enabled', 'false', now()) on conflict (key) do nothing;

create table public.evidence_retention_runs (
  id uuid primary key default gen_random_uuid(),
  as_of date not null,
  dry_run boolean not null,
  worker_id text not null check (length(worker_id) between 1 and 120),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  candidates int check (candidates >= 0),
  purged int check (purged >= 0),
  failed int check (failed >= 0),
  failures jsonb not null default '[]',
  check ((finished_at is null) = (candidates is null))
);
-- one real sweep per day; dry runs are unlimited
create unique index evidence_retention_runs_daily on public.evidence_retention_runs (as_of) where not dry_run;
alter table public.evidence_retention_runs enable row level security;
create policy evidence_retention_runs_read on public.evidence_retention_runs for select to authenticated
  using (app_private.is_platform_role(array['owner','admin']));
revoke all on public.evidence_retention_runs from anon, authenticated;
grant select on public.evidence_retention_runs to authenticated;

-- Claim a sweep. Returns the run id, or null when the switch is off (real sweeps) or the day is already claimed.
create or replace function public.claim_evidence_retention_run(p_as_of date, p_worker text, p_dry_run boolean default false) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform app_private.require((select auth.uid()) is null, 'retention runs in the worker only', '42501');
  if not p_dry_run and coalesce((app_private.setting('evidence_retention_sweep_enabled') #>> '{}')::boolean, false) is not true then
    return null;
  end if;
  insert into public.evidence_retention_runs (as_of, dry_run, worker_id) values (p_as_of, p_dry_run, p_worker)
  on conflict (as_of) where not dry_run do nothing
  returning id into v_id;
  return v_id;
end; $$;
revoke all on function public.claim_evidence_retention_run(date, text, boolean) from public, anon, authenticated;
grant execute on function public.claim_evidence_retention_run(date, text, boolean) to service_role;

create or replace function public.finish_evidence_retention_run(p_run uuid, p_candidates int, p_purged int, p_failures jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'retention runs in the worker only', '42501');
  perform app_private.require(jsonb_typeof(coalesce(p_failures, '[]')) = 'array', 'failures must be a JSON array', '22023');
  update public.evidence_retention_runs
     set finished_at = now(), candidates = p_candidates, purged = p_purged, failed = jsonb_array_length(coalesce(p_failures, '[]')),
         failures = coalesce(p_failures, '[]')
   where id = p_run and finished_at is null;
  perform app_private.require(found, 'retention run not found or already finished', 'P0002');
  if jsonb_array_length(coalesce(p_failures, '[]')) > 0 then
    perform app_private.emit('evidence.purge_failed', app_private.platform_org_id(), p_run::text,
      jsonb_build_object('failed', jsonb_array_length(p_failures), 'purged', p_purged));
  end if;
end; $$;
revoke all on function public.finish_evidence_retention_run(uuid, int, int, jsonb) from public, anon, authenticated;
grant execute on function public.finish_evidence_retention_run(uuid, int, int, jsonb) to service_role;

-- Completed runs are history: they cannot be rewritten or deleted.
create or replace function app_private.retention_run_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or old.finished_at is not null then
    raise exception 'evidence_retention_runs: completed runs are append-only' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger evidence_retention_runs_guard before update or delete on public.evidence_retention_runs
  for each row execute function app_private.retention_run_guard();

-- The switch: platform owner/admin, privileged session, a reason, audited. Enabling is refused unless the policy is recorded.
create or replace function public.set_evidence_retention_sweep(p_enabled boolean, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb := app_private.setting('evidence_retention_sweep_enabled');
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 20, 'a reason of at least 20 characters is required', '22023');
  perform app_private.require(not p_enabled or exists (select 1 from public.readiness_items where code = 'R24' and status = 'PASS'),
    'enabling the purge needs the published retention policy (R24 PASS)', '22023');
  insert into app_private.settings values ('evidence_retention_sweep_enabled', to_jsonb(p_enabled), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform app_private.audit(app_private.platform_org_id(), 'evidence.retention_sweep_set', 'setting', 'evidence_retention_sweep_enabled',
    jsonb_build_object('enabled', v_before), jsonb_build_object('enabled', p_enabled, 'reason', trim(p_reason)));
end; $$;
revoke all on function public.set_evidence_retention_sweep(boolean, text) from public, anon;
grant execute on function public.set_evidence_retention_sweep(boolean, text) to authenticated;
