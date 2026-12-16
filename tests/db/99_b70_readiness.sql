-- B70: R51–R70 extend the register without granting anything.
\ir _helpers.sql
\ir _fixtures.sql
select t.ok((select count(*) = 70 from public.readiness_items), 'B70: register holds R01–R70');
select t.ok((select count(*) = 20 from public.readiness_items where code between 'R51' and 'R70' and status = 'NOT_TESTED' and verified_by is null),
  'B70: every new item starts NOT_TESTED with no verifier');
select t.ok((select required_environment = 'production' from public.readiness_items where code = 'R70'), 'B70: independent release approval needs real-world evidence');
select t.ok((select required_environment = 'staging' from public.readiness_items where code = 'R55'), 'B70: hosted identity cannot pass on local evidence');
select t.ok((select required_items @> array['R10','R50','R64','R67','R69','R70'] from public.readiness_gates where code = 'controlled_pilot'),
  'B70: the pilot gate keeps its items and adds provider reconciliation, backup operator, demand and release approval');
select t.ok((select required_items @> array['R01','R51','R52'] from public.readiness_gates where code = 'local_development'), 'B70: local gate adds test isolation and assertion integrity');
select t.ok((select bool_and(not (e->>'eligible')::boolean) from jsonb_array_elements(app_private.gate_state()) e), 'B70: no gate becomes eligible from the extension');
