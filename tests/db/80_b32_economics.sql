-- B32 financial assumptions registry and founder command-center extension.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select count(*) = 1 and bool_and(version = 'fa-planning-conservative-v1') from public.financial_assumption_versions where status = 'active'),
  'L11: exactly one active assumption set (conservative planning)');
select t.ok((select kind = 'historical' and status = 'reference' from public.financial_assumption_versions where version = 'fa-historical-synthetic-seed-560'),
  'historical $560 synthetic seed kept as reference');
select t.ok((select sum((l->>'amountCents')::int) = 120000 from public.financial_assumption_versions v, jsonb_array_elements(v.payload->'lines') l
  where v.version = 'fa-planning-conservative-v1' and l->>'basis' = 'fixed'), 'planning fixed overhead = $1,200');
select t.ok((select cardinality(app_private.assumption_errors(payload)) = 0 from public.financial_assumption_versions where version = 'fa-planning-conservative-v1'), 'registry passes server rules');
select t.throws($$select public.save_financial_assumptions('fa-bad-1', 'double counted', 'planning',
  '{"lines":[{"category":"payment_processing","scope":"monthly","basis":"fixed","amountCents":2500}]}', '{"errors":0}', true)$$, 'double-counted', 'processing outside pricing policy rejected');
select t.throws($$select public.save_financial_assumptions('fa-bad-2', 'dup', 'planning',
  '{"lines":[{"category":"mapping","scope":"x","basis":"fixed","amountCents":1},{"category":"mapping","scope":"x","basis":"fixed","amountCents":2}]}', '{"errors":0}', false)$$, 'duplicate', 'duplicate line rejected');
select t.throws($$select public.save_financial_assumptions('fa-hist-2', 'old', 'historical', '{"lines":[]}', '{"errors":0}', true)$$, 'historical', 'historical sets cannot be active');
select t.throws($$select public.save_financial_assumptions('fa-err-1', 'has errors', 'planning', '{"lines":[]}', '{"errors":2}', true)$$, 'validation errors', 'sets with validation errors cannot be activated');
select public.save_financial_assumptions('fa-planning-v2', 'Planning v2', 'planning', '{"lines":[{"category":"mapping","scope":"tier","basis":"fixed","amountCents":3000}]}', '{"errors":0}', true);
select t.ok((select version from public.financial_assumption_versions where status = 'active') = 'fa-planning-v2'
  and (select status from public.financial_assumption_versions where version = 'fa-planning-conservative-v1') = 'reference', 'activating a new version demotes the old one');
select t.as_service(null);
select t.throws($$update public.financial_assumption_versions set payload = '{"lines":[]}' where version = 'fa-planning-v2'$$, 'immutable', 'assumption payloads immutable');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws($$select public.save_financial_assumptions('fa-x-1', 'x', 'planning', '{"lines":[]}', '{"errors":0}', false)$$, 'owner or admin', 'dispatcher cannot save assumptions');
select t.ok((select count(*) = 0 from public.financial_assumption_versions), 'dispatcher cannot read founder assumptions');
select t.ok((public.command_center_extended() ? 'money') and (public.command_center_extended() ? 'ai_workforce') and (public.command_center_extended()->>'source') like 'live database%',
  'command center extension available to ops with source label');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.command_center_extended()$$, 'platform staff only', 'merchants cannot open the command center extension');
