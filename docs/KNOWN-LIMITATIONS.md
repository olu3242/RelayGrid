# Known limitations and release notes

## Release notes — B04–B20 (PR #2, local/CI scope)
**Database:** 16 migrations covering:
- identity and workspaces;
- order engine;
- versioned pricing (v2 active);
- capacity, routing, dispatch, custody, exceptions;
- ledger;
- simulation storage, governed agents, CRM capture, tracking and feedback, capture-only notifications, founder command center, readiness register;
- dispatch candidate feed;
- failed-attempt and return evidence.

**App:** Next.js persona workspaces:
- HQ, ops, merchant, courier, fleet, customer, finance;
- simulator, agents, CRM, network, readiness;
- the landing page and anonymous tracking.

**Tests:** 283 SQL assertions, 74 unit, 29 integration and 4 E2E, all passing. CI runs both a database job and an app job.

## Limitations
| # | Limitation | Impact | Path forward |
|---|---|---|---|
| L1 | Local session adapter only; no hosted Supabase Auth adapter or MFA enrolment UI | Cannot run hosted | BLK-001 |
| L2 | Distances are haversine × 1.3 detour (labelled `approximate`); no road-network provider | Mileage/ETA estimates; floors use conservative assumptions | Integrate provider with fallback (G19) |
| L3 | Evidence files stored on local disk (`EVIDENCE_DIR`) | Not durable; single host | Private object storage bucket |
| L4 | Payments, payouts and background checks are simulated | No real money or screening | BLK-003/004 |
| L5 | Notifications captured only, never delivered | Recipients get no SMS/email | Provider + consent review (NO-GO now) |
| L6 | Agents use deterministic simulated brains | No model reasoning | R29 evaluation |
| L7 | No offline-first courier client; the server contract (idempotent client event ids, 72 h window) exists | Couriers need connectivity in the web workspace | PWA |
| L8 | Merchant billing for returns undecided | Returns earn no revenue | D-020 |
| L9 | Accessibility, mobile and performance not audited | Unknown | Audits (R-items NOT_TESTED) |
| L10 | Re-planning a failed order (`failed → planned`) keeps the original route link | That route cannot complete automatically until the order leaves it | Detach route on re-plan (next batch) |
| L11 | Simulator overhead default ($1,200/mo) differs from the seeded fixed costs ($560/mo); command center uses recorded fixed costs | Simulation more conservative than seed | Founder to confirm actual fixed costs |
| L12 | Default scenario misses KPI targets for deliveries/hour (<3), deadhead (27% > 20%) and positive routes (99%) | Economics need denser scheduled routes | Merchant mix + scheduled batching |

## Status after B21–B35
Every row's verification plan and closure condition is in `docs/execution/GAP-CLOSURE-REGISTER.md`.

| # | Now |
|---|---|
| L1 | Engineering closed (B22 adapter, fail-closed); hosted run BLOCKED (BLK-001) |
| L2 | Engineering closed (B23 quality classes, OSRM adapter); no provider deployed. **B75:** offers are held when the distance basis is UNAVAILABLE, wider than `routing_confidence.max_uncertainty_pct` (35) or older than `max_age_minutes` (180); a stale estimate is re-measured once with the configured adapter |
| L3 | Engineering closed (B26 private storage adapters); hosted bucket BLOCKED |
| L4 | SIMULATED provider seams (B28); real providers BLOCKED (BLK-003/004) |
| L5 | Consent and duplicate prevention added (B31); still capture-only by mandate |
| L6 | Governed inference adapter with budgets (B30); deterministic fallback by default |
| L7 | Closed: offline PWA (B25), verified in a real browser (Chromium, CI) |
| L8 | Closed in engineering: responsibility-based return billing (D-023); counsel review open |
| L9 | Automated persona/a11y/mobile suite (B34) in Chromium, Firefox and WebKit (CI); manual assistive-technology UAT and load testing NOT_TESTED |
| L10 | Closed (B27) |
| L11 | Closed in engineering: one active assumption version (B32); real invoices NOT_TESTED |
| L12 | Partially closed: deadhead target met in simulation; ≥ 3 deliveries/h still unmet; real routes NOT_TESTED |

## New limitations found in B21–B35
| # | Limitation | Impact | Path forward |
|---|---|---|---|
| L13 | Firefox and WebKit run only in CI; the local machine has Chromium only | Cross-browser failures surface only after a push | Keep the CI step; run locally where browsers are installed |
| L14 | Race safety verified locally under parallel connections (B37: idempotent create, double accept, double settle, duplicate provider callbacks, concurrent outbox workers) and local latency recorded; no load or soak test on staging | Capacity under real concurrency and network unknown | Load test on staging before UAT |
| L15 | Retention sweep implemented and scheduled in the worker (B36, off by default, gated on R24); not deployed; record-retention periods not published | Retention not enforced until R24 is published and a worker is deployed | Publish R24, enable the switch, deploy the worker (R11) |
| L16 | No backup operator. (B68: the gap is now explicit in the system: `backup_operator_user_id` is null, the intervention queue shows a standing continuity item, and overdue escalations say nobody is staffed. The SOP is BUSINESS-CONTINUITY §3) | A founder outage pauses operations | Recruit and train a backup, record them, and run the §3 drill with a real person for R10 |
| L17 | Statements, invoices (B80) and the journal export show simulated money until a processor is integrated. Invoices, aging, courier and fleet statements exist locally (`docs/FINANCE-OPERATIONS.md`) | Not usable for real accounting | R14/R45 |
| L18 | Workspace route guard wraps pages only (handlers carry their own checks). **B48 defect, fixed:** the guard was in the shared `/app` layout, which App Router does not re-render on client-side navigation, so a soft navigation rendered another persona's page shell (data stayed RLS-scoped; some pages also refused on their own). It is now a per-route layout (`app/app/<route>/layout.tsx` → `WorkspaceGuard`), rendered on every navigation; an E2E soft-navigation regression and a unit check that every persona route has its guarding layout keep it so. B38 coverage test still classifies every route | Defence in depth; a new route fails CI until it is classified and guarded | Keep both tests; add a guarding layout for each new persona route |
| L19 | **Mitigated in B81.** Client attribution is deployment-aware (`TRUSTED_PROXY` = `vercel`, `hops:N` or `none`; required outside local/CI, startup fails closed). A spoofed `X-Forwarded-For` prefix no longer changes the bucket. IPv6 is bucketed by /64. `RATE_LIMIT_SALT` (≥ 32 chars) is required outside local/CI. Remaining: limits still live in the application database, and there is no edge/CDN limiter | Volumetric attacks still reach the app; `none` mode shares one per-address bucket (the account and token scopes still apply) | Set `TRUSTED_PROXY` for the host; add platform/edge limits when hosted (not executed: BLK-001) |
| L20 | **Engineering closed locally in B81.** An approved erasure plans tasks for the identity-provider account and each evidence object (`erasure_tasks`). The worker deletes the identity through the adapter: local scrub, or provider soft delete through the admin API. It deletes evidence bytes in the same transaction as the purge decision. Legal hold, open order or case, and the retention window hold a task until the hold ends. Failures back off and dead-letter into a `privacy` intervention, with an audited human retry. Remaining: provider soft delete is verified only against a recorded contract (BLK-001), and the legal basis and retention periods (R24) are not legally reviewed | Hosted provider behaviour unproven; retention periods unvalidated | Hosted run after BLK-001; legal review (R24) |
| L21 | **Resolved locally (B78).** Each claim carries a lease epoch (fencing token). The worker runs fence → handler → fenced completion in one transaction, so a handler's database effects and its completion commit together or not at all. A handler that runs past the 300 s lease keeps its row lock, so it is not reclaimed; a worker whose lease was taken over before it started is fenced and commits nothing; agent runs dedupe on the source event | Effects outside the database (a live inference call, a provider send) are not rolled back. Inference is disabled by default; provider sends run in their own claimed queue with dedupe keys | Verify on staging once a hosted worker exists (BLK-001) |
| L22 | GitHub Actions are pinned to major tags, not commit SHAs | A compromised action tag would run in CI | Pin to SHAs (needs a maintainer with access to the action repositories) |
| L23 | **Resolved locally (B77).** WF20 v2: the worker tick closes each America/Chicago day at 21:00 via `run_scheduled_day_close` (advisory lock, 7-day catch-up, retry with backoff, then a scheduler intervention); capacity is released on close. Recurring generation (WF03) has run on the tick since B67 | Hosted scheduling is unverified until a hosted worker runs (BLK-001) | Verify on staging once a hosted worker exists |
| L24 | Not implemented: document-expiry reminders (WF22) and the WF24 backup handover. Resolved locally: WF15 courier compensation (B74), WF05 vehicle registry (B72) and fleet statement/payout (B80), WF16 invoice documents (B80), WF21 outcome feedback (B79) | These workflows end with a manual or missing step | Tracked as NOT_IMPLEMENTED steps in the workflow registry |
| L25 | No backup operator is staffed (WF24). The continuity workflow is a definition only | Single-operator risk for the pilot | Staff and train a backup; run the L16 drill |
| L26 | **Partially resolved (B74).** Every cost component is now computed and shown separately: loaded, pickup, empty-between-stops and attributable-return miles; merchant waiting; service time; vehicle cost; engaged-, working- and available-hour net. A versioned policy `pilot-courier-comp-v3` (v2 plus a binding ≥ $20 net per working hour floor including the return and expected waiting) is enforced at quote, planning, offer, acceptance, reassignment and return when active. It ships as a **draft**: under v3 no standalone order is viable at pilot list price (batches of 3+ are). Modelled, capacity dispatch under v3 nets couriers $21.64–23.03/engaged h incl. the end-of-day return, but completes 71–108 orders on time vs 137–182, with 24–29% less contribution (`docs/execution/DISPATCH-BENCHMARK.md`). WF15 cancellation and ops-reassignment compensation are automated (B74). Parking/tolls still count only when the planner supplies them | With v2 active, courier net per working hour incl. return can still fall below $20 | Founder decision D-047: activate v3 (`activate_pricing_policy`), with a consolidation/repricing plan; toll/parking data source |
| L27 | The merchant pipeline sweep runs on the worker tick (latency = tick interval); merchants converted before B67 without recorded price/commitment evidence stay ONBOARDING; qualification answers and all commercial evidence are human-entered and unverified; assessments use planning distance bands, not routed addresses | A merchant can look less advanced than reality until evidence is recorded | Record evidence for legacy merchants; route real pickup addresses once known (B60) |
| L28 | **Partially resolved (B75): mitigated, not measured.** Still no real road network is loaded: Geofabrik resets the connection mid-exchange through the proxy, and the Docker daemon is absent (BLK-007). The prebuilt OSRM engine runs locally, but only on the synthetic grid. Every San Antonio distance remains APPROXIMATE (haversine × 1.30, ±25%). `scripts/osrm/compare-san-antonio.ts` records the seven pairs as BLOCKED; pointed at an engine whose graph does not cover San Antonio, it refuses all seven (snap 11,102 km > 250 m) instead of labelling them. The B75 gate holds any route whose pay basis cannot be protected | Route pay, price and density figures carry the ±25% band; offers within the band proceed on the max(approximate, measured) basis | Where an extract is reachable: build it with `OSM=… scripts/osrm/verify-local.sh`, serve it, run `OSRM_URL=… npx tsx scripts/osrm/compare-san-antonio.ts` (MEASURED_LOCAL only if all 7 pairs are ROAD_NETWORK_LOCAL), then decide whether to tighten `max_uncertainty_pct` |
| L29 | Provider callbacks and the B80 scheduled pull reconciliation (missing / duplicate / delayed / mismatched) are verified against the simulated provider's own ledger only; no vendor sandbox has been used. Fleet payable (2100), fleet payouts and statements exist locally since B80 | Real provider semantics (settlement timing, list API paging, multi-currency) are unverified; non-USD fails explicitly | Select a processor (BLK-003), implement its `listTransactions` adapter, and run its no-cost sandbox through the same webhook route and scheduled pull |
| L30 | B68 load and soak figures are local, single-host measurements (`load-local.json`), not hosted capacity. A single worker processes at most 20 events per tick. Interventions refresh on the worker's evaluating tick (every 15th) or when staff open `/app/hq`; there is no external pager | Hosted throughput, network latency and pooler behaviour are unmeasured; a stopped worker is noticed only when someone opens HQ, or by an external probe of `/api/ready` (which needs a monitor, R11) | Measure again in hosted staging; add an external uptime monitor on `/api/ready` |
| L31 | B69 seven-day rehearsal is a controlled-clock run on a disposable local database with synthetic providers. All distances are APPROXIMATE (haversine × 1.3); founder workload is modelled minutes per recorded action; vehicle cost is an assumed 30¢/mile. Demand is reproducible per model, but execution varies run to run (planner tie-breaks follow generated ids; the database clock moves in real time between events), so results are reported as ranges over three runs | The figures size the operation; they are not road-measured, provider-verified or hosted evidence | Repeat with measured road distances (R23 OSRM extract) and in hosted staging; replace modelled minutes with logged founder time during the pilot |
| L32 | **Partially resolved (B73).** A capacity-aware engine now plans only for couriers free within the horizon. It holds each route for its courier and replans on events (ready, cancel, completion, decline/expiry, exception, availability, capacity). Modelled against wave dispatch (`docs/execution/DISPATCH-BENCHMARK.md`): utilization rises from 32–54% to 46–67%, rejections fall from 41–79 to 0, and deliveries per engaged hour rise from 1.76–1.79 to 1.91–1.98. Delays rise in 4 of 6 runs. Inserting into an already-offered route is engine-only, with no DB add-stop RPC. The default mode is `off` | Throughput is still below ≥ 3 deliveries/engaged h, empty miles are 45–51% against ≤ 20%, and courier net incl. return is $18.40–19.64/h against ≥ $20. Distances are APPROXIMATE (L28); acceptance is assumed | Add the DB stop-insertion RPC, measure on real demand density, then decide whether to turn on `capacity_dispatch_mode` |
| L33 | **Resolved locally (B77).** WF10 v2 ends at `delivery.settlement_eligible`; settlement follows the finance cadence (12:00 and 18:00 America/Chicago, 120 min grace). Only orders unsettled past their due time open a finance-owned settlement intervention | Settlement remains manual by design (no automatic money movement) | Founder may change the cadence setting `finance_settlement_cadence` |
