-- B35: readiness items R31–R50, full evidence provenance (scope, environment, commit, expiry, corrective action) and
-- ten GO/NO-GO gates. A gate is eligible only when every required item has an unexpired PASS recorded in an environment at
-- least as strong as the item requires. Eligibility never becomes a GO by itself: a platform owner/admin records the decision
-- (G50). Territory commercialization GO is refused outright in this version (D-003).

------------------------------------------------------------------------------------------------------------
-- 1. Evidence provenance on readiness_items
------------------------------------------------------------------------------------------------------------
alter table public.readiness_items
  add column required_environment text not null default 'staging' check (required_environment in ('local','ci','staging','production')),
  add column environment text check (environment in ('local','ci','staging','production')),
  add column commit_sha text check (commit_sha ~ '^[0-9a-f]{7,40}$'),
  add column scope text check (length(scope) <= 500),
  add column expires_at timestamptz,
  add column corrective_action text check (length(corrective_action) <= 1000);

-- New PASS writes must name the environment and commit and carry an expiry; a FAIL must name a corrective action.
-- NOT VALID: rows written before B35 are not re-judged; every later write is.
alter table public.readiness_items
  add constraint readiness_pass_requires_provenance
    check (status <> 'PASS' or (environment is not null and commit_sha is not null and expires_at is not null)) not valid,
  add constraint readiness_fail_requires_corrective_action
    check (status <> 'FAIL' or length(coalesce(corrective_action,'')) >= 10) not valid;

insert into public.readiness_items (code, category, title) values
 ('R31','operations','Road routing quality verified (provider-verified or road-network distances; no approximate distances presented as verified)'),
 ('R32','courier','Offline courier workflow verified (queue, 72 h window, exactly-once replay, conflicts, sign-out cleanup)'),
 ('R33','data','Private evidence storage verified (private bucket, signed short-lived links, checksum, retention)'),
 ('R34','operations','Failed-order replanning verified (detach after custody resolution, partial multi-stop completion)'),
 ('R35','finance','Return billing implemented (D-020 responsibility classes A–F, merchant agreement terms)'),
 ('R36','merchant','Merchant price acceptance verified (at least 3 recorded price conversations on pricing v2)'),
 ('R37','merchant','Three merchant commitments verified (signed or written commitments; no fabricated commitments)'),
 ('R38','courier','Courier compensation economics verified (net >= $20/h excluding tips on real routes)'),
 ('R39','finance','Positive dispatch contribution verified on every auto-approved route'),
 ('R40','operations','Empty mileage target verified (<= 20% deadhead on real routes)'),
 ('R41','operations','Delivery density target verified (>= 3 deliveries per courier hour on real routes)'),
 ('R42','finance','Founder income reconciled against the ledger (driving pay and distribution capacity not double-counted)'),
 ('R43','finance','Operating expenses verified against real invoices and the active assumption version'),
 ('R44','finance','Working capital adequacy verified (cash reserve covers payout float and fixed costs)'),
 ('R45','finance','Payment and payout sandbox reconciliation (signed webhooks, duplicate callbacks, failed payout recovery)'),
 ('R46','courier','Screening provider readiness (contracted provider sandbox; simulated screening never shown as completed)'),
 ('R47','operations','Notification consent and delivery readiness (consent, opt-out, duplicate prevention, real provider sandbox)'),
 ('R48','ai','Agent governance and evaluation (instruction versions, budgets, kill switch, forbidden actions, evaluation set)'),
 ('R49','operations','Full operational rehearsal (one synthetic operating day on hosted staging with the founder run-book)'),
 ('R50','operations','Independent pilot launch approval (named approver, all mandatory items PASS and unexpired)')
on conflict (code) do nothing;

-- Minimum environment an item's evidence must come from. Hosted-worded items need staging; real-world outcomes need production.
update public.readiness_items set required_environment = v.env from (values
 ('R01','ci'),('R02','staging'),('R03','staging'),('R04','ci'),('R05','ci'),('R06','staging'),('R07','staging'),('R08','ci'),
 ('R09','staging'),('R10','production'),('R11','staging'),('R12','staging'),('R13','staging'),('R14','staging'),('R15','staging'),
 ('R16','production'),('R17','staging'),('R18','production'),('R19','production'),('R20','production'),('R21','production'),
 ('R22','production'),('R23','production'),('R24','production'),('R25','staging'),('R26','staging'),('R27','staging'),
 ('R28','staging'),('R29','staging'),('R30','ci'),
 ('R31','staging'),('R32','ci'),('R33','staging'),('R34','ci'),('R35','ci'),('R36','production'),('R37','production'),
 ('R38','production'),('R39','production'),('R40','production'),('R41','production'),('R42','production'),('R43','production'),
 ('R44','production'),('R45','staging'),('R46','staging'),('R47','staging'),('R48','ci'),('R49','staging'),('R50','production')
) v(code, env) where readiness_items.code = v.code;

create or replace function app_private.env_rank(p text) returns int language sql immutable set search_path = '' as $$
  select case p when 'local' then 1 when 'ci' then 2 when 'staging' then 3 when 'production' then 4 else 0 end $$;

-- Why an item does not count (null = it counts). Never infers PASS from anything other than a recorded, unexpired PASS.
create or replace function app_private.readiness_gap(i public.readiness_items) returns text language sql stable set search_path = '' as $$
  select case
    when i.status <> 'PASS' then lower(i.status)
    when i.expires_at is null or i.expires_at <= now() then 'expired'
    when app_private.env_rank(i.environment) < app_private.env_rank(i.required_environment) then 'evidence from ' || coalesce(i.environment,'unknown') || ', needs ' || i.required_environment
    else null end $$;

create or replace function public.record_readiness_evidence(
  p_code text, p_status text, p_evidence text, p_ref text default null, p_environment text default null, p_commit_sha text default null,
  p_scope text default null, p_expires_at timestamptz default null, p_corrective_action text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare old public.readiness_items; v_exp timestamptz;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_status in ('PASS','FAIL','BLOCKED','NOT_TESTED','NOT_APPLICABLE'), 'unknown readiness status', '22023');
  select * into old from public.readiness_items where code = p_code for update;
  perform app_private.require(found, 'unknown readiness item', '22023');
  if p_status = 'PASS' then
    perform app_private.require(length(coalesce(p_evidence,'')) >= 20, 'readiness_pass_requires_evidence: PASS needs written evidence (at least 20 characters)', '23514');
    perform app_private.require(p_environment is not null and p_commit_sha is not null, 'PASS needs the environment and the commit SHA the evidence came from', '22023');
    v_exp := coalesce(p_expires_at, now() + interval '90 days');
    perform app_private.require(v_exp > now() and v_exp <= now() + interval '365 days', 'PASS expiry must be in the future and within 365 days', '22023');
  end if;
  update public.readiness_items set status = p_status, evidence = p_evidence, evidence_ref = p_ref,
         environment = p_environment, commit_sha = lower(p_commit_sha), scope = p_scope,
         expires_at = case when p_status = 'PASS' then v_exp end, corrective_action = p_corrective_action,
         verified_by = case when p_status = 'PASS' then auth.uid() end, verified_at = case when p_status = 'PASS' then now() end,
         updated_at = now() where code = p_code;
  perform app_private.audit(null, 'readiness.updated', 'readiness_item', p_code,
    jsonb_build_object('status', old.status, 'environment', old.environment, 'commit', old.commit_sha),
    jsonb_build_object('status', p_status, 'ref', p_ref, 'environment', p_environment, 'commit', lower(p_commit_sha), 'expires_at', v_exp));
end; $$;
revoke all on function public.record_readiness_evidence(text,text,text,text,text,text,text,timestamptz,text) from public, anon;
grant execute on function public.record_readiness_evidence(text,text,text,text,text,text,text,timestamptz,text) to authenticated;

-- The B20 entry point keeps working for non-PASS statuses; a PASS must carry provenance, so it is routed to the new function
-- (which refuses it without environment + commit).
create or replace function public.set_readiness_status(p_code text, p_status text, p_evidence text, p_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.record_readiness_evidence(p_code, p_status, p_evidence, p_ref);
end; $$;

------------------------------------------------------------------------------------------------------------
-- 2. GO / NO-GO gates
------------------------------------------------------------------------------------------------------------
create table public.readiness_gates (
  code text primary key check (code ~ '^[a-z_]{3,40}$'),
  position int not null unique,
  title text not null,
  prerequisite_gate text references public.readiness_gates(code),
  required_items text[] not null,
  human_decision_note text not null
);
alter table public.readiness_gates enable row level security;
revoke all on public.readiness_gates from anon, authenticated;
grant select on public.readiness_gates to authenticated;
create policy readiness_gates_read on public.readiness_gates for select to authenticated using (app_private.is_platform_staff());

insert into public.readiness_gates (code, position, title, prerequisite_gate, required_items, human_decision_note) values
 ('local_development', 1, 'Local development', null, array['R01','R04','R05','R08'], 'Engineering lead confirms the CI suites on the recorded commit.'),
 ('integrated_demo', 2, 'Integrated demonstration (synthetic data)', 'local_development', array['R30','R32','R34','R35','R48'], 'Demonstrations use synthetic data and label every simulated value.'),
 ('merchant_discovery', 3, 'Merchant discovery (interviews, no outreach automation)', 'integrated_demo', array['R24'], 'Founder authorizes each external conversation personally; automated outreach stays NO-GO.'),
 ('pricing_validation', 4, 'Pricing validation (v2 hypothesis)', 'merchant_discovery', array['R16','R36'], 'Pricing v2 stays a hypothesis until merchants accept it in recorded conversations.'),
 ('hosted_staging', 5, 'Hosted staging', 'integrated_demo', array['R02','R03','R06','R07','R25','R26','R27','R31','R33'], 'Requires hosted project access (BLK-001) and no paid commitment without approval.'),
 ('uat', 6, 'Human user acceptance testing', 'hosted_staging', array['R09','R11','R13','R28','R45','R46','R47','R49'], 'UAT sign-off per docs/UAT-HANDBOOK.md; automated tests are not UAT.'),
 ('controlled_pilot', 7, 'Controlled San Antonio pilot', 'uat', array['R10','R12','R14','R15','R17','R18','R19','R20','R21','R22','R23','R37','R44','R50'], 'Independent pilot approval (R50) by a named approver.'),
 ('full_san_antonio_operations', 8, 'Full San Antonio operations', 'controlled_pilot', array['R29','R38','R39','R40','R41','R42','R43'], 'Courier and density targets met on real routes; founder income reconciled.'),
 ('geographic_expansion', 9, 'Geographic expansion', 'full_san_antonio_operations', array['R38','R39','R40','R41','R42','R43','R44'], 'Repeatable unit economics in San Antonio first.'),
 ('territory_commercialization', 10, 'Territory commercialization', 'geographic_expansion', array['R19','R21','R23','R50'], 'Refused in this version (D-003: territory operators run disabled). Needs a superseding founder decision and counsel.');

create table public.readiness_gate_decisions (
  id uuid primary key default gen_random_uuid(),
  gate_code text not null references public.readiness_gates(code),
  decision text not null check (decision in ('GO','NO_GO')),
  rationale text not null check (length(rationale) between 20 and 2000),
  commit_sha text check (commit_sha ~ '^[0-9a-f]{7,40}$'),
  snapshot jsonb not null,
  decided_by uuid not null references auth.users(id),
  decided_at timestamptz not null default now()
);
create trigger readiness_gate_decisions_append_only before update or delete on public.readiness_gate_decisions
  for each row execute function app_private.append_only();
alter table public.readiness_gate_decisions enable row level security;
revoke all on public.readiness_gate_decisions from anon, authenticated;
grant select on public.readiness_gate_decisions to authenticated;
create policy readiness_gate_decisions_read on public.readiness_gate_decisions for select to authenticated using (app_private.is_platform_staff());

-- Computed state of every gate. 'decision' is the latest recorded human decision (NO_GO when none was recorded).
create or replace function app_private.gate_state() returns jsonb language sql stable set search_path = '' as $$
  with g as (select * from public.readiness_gates),
  gaps as (
    select g.code, coalesce(jsonb_agg(jsonb_build_object('item', i.code, 'reason', app_private.readiness_gap(i)) order by i.code)
             filter (where app_private.readiness_gap(i) is not null), '[]'::jsonb) missing,
           count(*) filter (where app_private.readiness_gap(i) is null) satisfied, count(*) total
      from g join public.readiness_items i on i.code = any (g.required_items) group by g.code),
  latest as (select distinct on (gate_code) gate_code, decision, decided_at, rationale from public.readiness_gate_decisions order by gate_code, decided_at desc, id)
  select coalesce(jsonb_agg(jsonb_build_object(
      'code', g.code, 'position', g.position, 'title', g.title, 'prerequisite', g.prerequisite_gate,
      'required', to_jsonb(g.required_items), 'satisfied', x.satisfied, 'total', x.total, 'missing', x.missing,
      'prerequisite_go', g.prerequisite_gate is null or coalesce(pl.decision = 'GO', false),
      'eligible', jsonb_array_length(x.missing) = 0 and (g.prerequisite_gate is null or coalesce(pl.decision = 'GO', false)) and g.code <> 'territory_commercialization',
      'decision', coalesce(l.decision, 'NO_GO'), 'decided_at', l.decided_at, 'note', g.human_decision_note) order by g.position), '[]'::jsonb)
  from g join gaps x on x.code = g.code
  left join latest l on l.gate_code = g.code
  left join latest pl on pl.gate_code = g.prerequisite_gate $$;

create or replace function public.readiness_gate_status() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_staff(), 'platform owner/admin only');
  return app_private.gate_state();
end; $$;
revoke all on function public.readiness_gate_status() from public, anon;
grant execute on function public.readiness_gate_status() to authenticated;

create or replace function public.record_gate_decision(p_gate text, p_decision text, p_rationale text, p_commit_sha text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare st jsonb; v_id uuid;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(p_decision in ('GO','NO_GO'), 'decision must be GO or NO_GO', '22023');
  perform app_private.require(length(coalesce(p_rationale,'')) >= 20, 'a decision needs a written rationale (at least 20 characters)', '22023');
  select e into st from jsonb_array_elements(app_private.gate_state()) e where e->>'code' = p_gate;
  perform app_private.require(st is not null, 'unknown gate', '22023');
  if p_decision = 'GO' then
    perform app_private.require(p_gate <> 'territory_commercialization', 'territory commercialization is NO-GO in this version (D-003)', '42501');
    perform app_private.require((st->>'prerequisite_go')::boolean, 'prerequisite gate ' || coalesce(st->>'prerequisite','') || ' has no GO decision', '42501');
    perform app_private.require((st->>'eligible')::boolean, 'not eligible: ' || (st->'missing')::text, '42501');
    perform app_private.require(p_commit_sha is not null, 'a GO names the commit it applies to', '22023');
  end if;
  insert into public.readiness_gate_decisions (gate_code, decision, rationale, commit_sha, snapshot, decided_by)
    values (p_gate, p_decision, p_rationale, lower(p_commit_sha), st, auth.uid()) returning id into v_id;
  perform app_private.audit(null, 'readiness.gate_decided', 'readiness_gate', p_gate, null, jsonb_build_object('decision', p_decision, 'commit', lower(p_commit_sha), 'missing', st->'missing'));
  return v_id;
end; $$;
revoke all on function public.record_gate_decision(text,text,text,text) from public, anon;
grant execute on function public.record_gate_decision(text,text,text,text) to authenticated;
