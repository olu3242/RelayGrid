-- B46: read-only retention status for the founder health console. The switch lives in app_private.settings, which no
-- signed-in role can read; this exposes only the switch state, the R24 gate and today's candidate count to platform
-- owner/admin (others receive null). Changing the switch stays in set_evidence_retention_sweep (B36).
create or replace function public.evidence_retention_status(p_as_of date default current_date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when app_private.is_platform_role(array['owner','admin']) then jsonb_build_object(
    'enabled', coalesce((app_private.setting('evidence_retention_sweep_enabled'))::boolean, false),
    'policy_recorded', exists (select 1 from public.readiness_items where code = 'R24' and status = 'PASS'),
    'candidates', (select count(*) from public.evidence_retention_candidates(p_as_of)),
    'legal_holds', (select count(*) from public.evidence_objects where legal_hold and status = 'active'),
    'as_of', p_as_of) end
$$;
revoke all on function public.evidence_retention_status(date) from public, anon;
grant execute on function public.evidence_retention_status(date) to authenticated;
