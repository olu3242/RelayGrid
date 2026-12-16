-- B70: readiness items R51–R70. Every item starts NOT_TESTED: evidence is recorded by a signed-in staff member through
-- record_readiness_evidence (provenance enforced since B35); nothing here marks anything PASS.
insert into public.readiness_items (code, category, title, required_environment) values
 ('R51','infrastructure','Test isolation verified (one disposable database per integration file; no cross-file state)','ci'),
 ('R52','infrastructure','Assertion integrity verified (no swallowed assertion errors, no weakened or skipped required tests)','ci'),
 ('R53','operations','All persona workflows verified through their real entry points (docs/PERSONA-WORKFLOWS.md)','staging'),
 ('R54','security','Client-side navigation authorization verified (per-route guard, direct URL and in-app navigation)','ci'),
 ('R55','security','Hosted identity evidence complete (docs/HOSTED-VERIFICATION.md rows 1–14 on the hosted project)','staging'),
 ('R56','operations','Road-routing accuracy evidence complete (road-network distances vs approximations for San Antonio pairs)','staging'),
 ('R57','courier','Courier compensation enforcement verified at quote, offer, acceptance and material change','ci'),
 ('R58','finance','Automatic route contribution enforcement verified (no automatic dispatch at negative contribution)','ci'),
 ('R59','finance','Founder economics reconciliation verified (scenario grid bridges to the ledger with zero residual)','ci'),
 ('R60','infrastructure','Runtime OS durable execution verified (leases, retries, dead letters, heartbeat, at-least-once safety)','ci'),
 ('R61','operations','Workflow OS process lifecycle verified (WF01–WF25 instances, waits, monitor, requeue)','ci'),
 ('R62','operations','Cross-domain flow orchestration verified (event → worker → downstream command without manual steps)','ci'),
 ('R63','ai','All eight agents have execution evidence from real business events','ci'),
 ('R64','finance','Provider reconciliation verified against a provider sandbox (not only the simulated provider)','staging'),
 ('R65','merchant','Recurring order automation verified (timer-driven, versioned, pausable, holiday-aware, duplicate-proof)','ci'),
 ('R66','infrastructure','Worker interruption recovery verified without duplicate effects','ci'),
 ('R67','operations','Backup operator readiness verified (a named, trained backup operator; drill recorded)','production'),
 ('R68','operations','Seven-day operating rehearsal completed and reconciled each day','ci'),
 ('R69','merchant','Merchant demand and commercial assumptions validated with real merchants','production'),
 ('R70','legal','Independent release approval recorded by a named approver','production')
on conflict (code) do nothing;

-- The new items gate the stages they evidence. Existing required items are kept; nothing is removed.
update public.readiness_gates g set required_items = (select array_agg(distinct x order by x) from unnest(g.required_items || v.add) x)
  from (values
    ('local_development', array['R51','R52']),
    ('integrated_demo', array['R54','R57','R58','R59','R60','R61','R62','R63','R65','R66','R68']),
    ('hosted_staging', array['R55','R56']),
    ('uat', array['R53']),
    ('controlled_pilot', array['R64','R67','R69','R70'])) v(code, add)
 where g.code = v.code;
