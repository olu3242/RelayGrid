# Resume point

**Latest:** PRs #1–#17 are merged into `main` (B01–B135 and the Ziplogistics name), summarised in `docs/RELEASE-NOTES.md`. Everything below the staging section is history.

## Hosted staging: resumed on 2027-01-01

Done:
- Database: 66 migrations applied (up to `20270106000000`; `20270107000000` waits for its pull request), row-level security on all 110 public tables, private `evidence` bucket. The old pilot app's tables were moved to the private schema `legacy_pilot` with their data.
- Site: one project, built from `main` only (branch previews are off). It opens behind the hosting login. `/api/health` is 200; `/api/ready` is 503.

Still to do, in this order:
1. Add `DATABASE_URL` (transaction pooler, port 6543), `DATABASE_CA_CERT`, `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET` and `RATE_LIMIT_SALT` to the hosting project's Production settings. The host's own list shows none of the five has arrived.
2. Apply any migration newer than `20270106000000`, rehearsed with a rollback first. Code newer than the database reports not ready.
3. Redeploy and check that `/api/ready` is 200.
4. Set the sign-in site address and email sender; the owner signs in, is made HQ by the bootstrap command, and turns on two-factor verification.
5. Run `npx tsx scripts/hosted/preflight.ts` with the same settings: it names what is still missing.
6. The free database pauses after about a week without use; restoring it takes some minutes. A running worker keeps it awake.
7. Decide the worker host, and when to lift the hosting login: it blocks merchants, couriers and tracking links.

**Branches:**
- B02: `claude/compassionate-planck-v9ou2b`, PR olu3242/RelayGrid#1 (draft).
- B04–B20: `claude/relaygrid-b04-b20`, PR olu3242/RelayGrid#2 (draft), based on the PR #1 branch.
- B21–B35: `claude/relaygrid-b21-b35`, PR olu3242/RelayGrid#3 (draft), stacked on PR #2.
- B56–B70: `claude/relaygrid-b56-b70`, PR olu3242/RelayGrid#4 (draft), stacked on PR #3.
- B71–B85: `claude/relaygrid-b71-b85`, draft PR olu3242/RelayGrid#5, stacked on PR #4.

**B71–B85 checkpoints:**
- B71 (done): `docs/execution/TRACEABILITY-MATRIX.md` generated from pg_proc + callers + subscriptions + tests; 0 untested public commands (`tests/db/99_b71_command_coverage.sql`).
- B72 (done): fleet vehicle registry and driver lifecycle (`fleet_vehicles`, WF05 vehicles step observable), activation guard (platform ops only, verified and unexpired), HQ verification queue and partner-organization creation, intervention assignment, merchant member roles/removal, finance adjustments/reversals. E2E `workspace-fleet-hq.spec.ts`. UI gaps 50 → 41.
- B73 (done): capacity-aware dispatch, which closes L32 partially.
  - Engine `src/domains/dispatch/capacity-aware.ts` plans against courier free time, readiness, a wait limit and an economics gate.
  - Benchmark `docs/execution/DISPATCH-BENCHMARK.md`: capacity beats wave on completed, rejected, unserved, utilization and contribution in all 6 runs, and delays more orders in 4 of them.
  - DB (`20261225010000_b73_capacity_dispatch.sql`):
    - dispatch holds, with 55006 refusal;
    - event-driven `replan_requests` from 9 triggers;
    - `dispatch_courier_states()`.
  - The worker drains replans only when `capacity_dispatch_mode` is `"auto"`; the default is `"off"`. Ops has a "Plan for free couriers" button.
  - Integration `wave-h-capacity-dispatch.test.ts` covers event → replan → held offer, decline → re-offer, and racing planners.
  - Counts: DB 945, unit 184 (+6 skipped), integration 144, E2E 41.
- B74 (done; activation pending D-047): courier true economics.
  - `20261226000000_b74_courier_true_economics.sql`:
    - draft policy `pilot-courier-comp-v3` (working-hour floor incl. attributable return and waiting);
    - `offer_economics` component breakdown and closed-form `min_floor_pay_cents`;
    - quote working floor;
    - WF15 `courier_cancellation_compensation`, with event-subscribed assessment;
    - ops-reassignment compensation;
    - `courier_true_earnings`.
  - Fixed pre-existing defects: route-wide status loops moved cancelled orders, and a last-order cancellation left the route assigned and its capacity reserved.
  - Courier UI: offer breakdown and a true-earnings card (E2E `pilot.spec.ts`).
  - Benchmark: v3 rows added.
  - Counts: DB 977, unit 197 (+6 skipped), integration 144, E2E 41.
- B75 (done; L28 mitigated, not measured): routing-confidence hold.
  - `20261226010000_b75_routing_confidence.sql`:
    - `routing_confidence` setting;
    - `routing_confidence()` (UNAVAILABLE, uncertainty > 35%, stale > 180 min, SIMULATED in live mode);
    - BEFORE INSERT gate on `route_offers`;
    - `report_routing_hold` (audit + `route.routing_hold`, deduplicated hourly).
  - `dispatchRoute` and the capacity engine call `ensureRoutingConfidence`, which re-measures a stale estimate once and otherwise holds.
  - The ops table shows quality, ±%, source and time.
  - Harness `scripts/osrm/compare-san-antonio.ts`: BLOCKED (BLK-007: Geofabrik connection reset, no Docker daemon). Against the real OSRM engine on the synthetic graph, all 7 pairs were refused.
- B76 (done; D-052 pending): founder sustainability.
  - `src/domains/economics/sustainability.ts`:
    - expense evidence classes (all planning lines are estimated; 0 actual or quoted);
    - workload model `fw-planning-v1`;
    - `founder_first` sim mode for weekly driving budgets (0/10/20/30/40/46 h);
    - founder-pay double-count identities;
    - minimum sustainable configuration per $3k–$10k objective;
    - levers;
    - B63 reconciliation with changed inputs.
  - `/app/economics` shows it; E2E checks the dashboard against `founder-sustainability.json`.
  - Finding: $6,500 at ≤ 20 h/wk driving needs 60/day, 10 merchants and 26 days (48.6 h/wk total). It is not reachable at 22 days. Price +19% is the only single lever that works from the 45/day reference.
- B77 (done; L23 and L33 resolved locally): Workflow OS hardening.
  - `20261227000000_b77_workflow_os.sql`:
    - `wf_redefine` versioning (WF10, WF16, WF20 at v2);
    - settlement cadence + `delivery.settlement_eligible`;
    - `release_day_capacity` on close (`capacity.released`);
    - `scheduled_job_runs` + `run_scheduled_day_close` (worker tick, 21:00 America/Chicago, catch-up 7 days, retry/backoff → dead → scheduler intervention);
    - `operating_day_closes.source` (manual | scheduled);
    - settlement and scheduler intervention sources.
  - Local demo seed disables the schedule (operator path stays under E2E). Capability matrix: WORKFLOW-OS.md; runbook §6.14.
- B78 (done; L21 resolved locally): runtime fencing.
  - `20261228000000_b78_runtime_fencing.sql`:
    - `lease_epoch`, `outbox_fence`, fenced `outbox_complete` / `outbox_fail`;
    - reclaim skips locked (live) rows;
    - `runtime_recovery_log`;
    - agent-run `source_event` dedupe;
    - `runtime_status()`.
  - The worker commits handler + completion in one transaction. `/app/health` has a Runtime card. Doc: RUNTIME-RELIABILITY.md.
- B79 (done): agent outcome feedback and governed improvement.
  - `20261229000000_b79_agent_outcomes_improvement.sql`:
    - `agent_run_outcomes` + `record_agent_outcome` (people only);
    - WF21 v2 `outcome_feedback`;
    - `agent_performance`;
    - `agent_improvement_proposals` with propose / review (owner/admin, aal2, not the proposer) / activate (new instruction version).
  - The evaluator `src/domains/agents/improvement.ts` (agent-eval-v1) runs on `operations.day_closed` and via "Evaluate now".
  - `/app/agents`: outcome form, performance by version and mode, proposals queue.
  - Fixed: the SAGE "Run" button failed ("platform staff only"); `command_center()` is now read as the signed-in user.
- B80 (done): finance operations (`docs/FINANCE-OPERATIONS.md`).
  - `20261230000000_b80_finance_operations.sql`:
    - `merchant_invoices`, with append-only lines, numbering, void-only change, `merchant_receivables` aging and `merchant_invoice_document`;
    - fleet reclass 2000 → 2100 at each settlement batch, fleet payout instructions (held until the fleet is verified), `fleet_statement`, `my_courier_statement`;
    - simulated provider ledger plus `reconcile_provider_transactions` (missing / duplicate / delayed / mismatched), with a daily schedule, retry and dead-letter;
    - finance interventions; WF16 v3 `invoice` and WF05 v2 `statement`.
  - Fixed: the `interventions.source` check lacked `scheduler`, so B77's dead-lettered day close could not open its intervention.
  - Fixed: invoicing needed merchant names, and finance cannot read `organizations`; added `finance_merchant_directory()`.
  - UI: finance invoices, aging and provider reconciliation; merchant invoices; fleet statement; courier statement. Document route `/app/invoices/<id>`.
- B81 (done locally; hosted BLOCKED, BLK-001 re-checked with `get_project` and `list_migrations`): hosted readiness (`docs/HOSTED-VERIFICATION.md` §4).
  - L19: `src/server/client-address.ts` gives deployment-aware attribution (`TRUSTED_PROXY`), IPv6 /64 buckets, and requires the salt and proxy mode outside local/CI.
  - L20: `20261231000000_b81_erasure_lifecycle.sql`:
    - `erasure_tasks` is planned on approval;
    - holds are re-checked on each claim;
    - `erase_evidence_object` runs in the same transaction as the byte delete;
    - `erase_local_identity`;
    - backoff, dead letter, `privacy` intervention and `retry_erasure_task`.
  - Worker: `src/server/services/erasure.ts` and `adapters/identity-admin.ts` (local scrub / provider soft delete).
  - UI: *Erasure tasks* on `/app/privacy`.
  - Readiness: `scripts/hosted/provider-readiness.ts` covers 11 adapters, never reporting a hosted pass.
- B82 (done locally): merchant growth and customer automation (`20261231010000_b82_merchant_growth_customer.sql`).
  - L27: `record_legacy_merchant_evidence` (owner/admin, aal2, in order, sourced, audited) and `merchant_lifecycle_board()` (Interest → Retention, 9 steps); CRM *Merchant lifecycle* card.
  - Recurring: `merchant_contract_pauses`, `pause_merchant_contract` / `end_merchant_contract_pause`, `skipped_contract_paused`; DST spring-forward gap tested.
  - WF22 v2: `document_expiry_sweep` on the worker tick (30/14/7/1-day captured reminders, review at ≤ 7 days, automatic restriction at expiry), `document_renewed` trigger, `courier_documents` intervention.
  - Support: `support_requests`, `open_support_request` / `respond_support_request` / `close_support_request`, SLA setting, `support` intervention; customer *Help with a delivery*, ops *Support requests*.
  - Discovery kit: `docs/MERCHANT-DISCOVERY.md` (10 interviews, 3 pricing conversations, 3 written commitments; trackers; no outreach).
  - Evidence: `tests/db/99_b82_growth.sql`, `tests/integration/wave-h-growth.test.ts` → `docs/execution/evidence/merchant-growth.json`, E2E B82 in `workspace-controls.spec.ts`.
- B83 (done locally): continuity (`20261231020000_b83_continuity.sql`, BUSINESS-CONTINUITY §3/§8).
  - WF24 v2: designation (owner, MFA, ≤ 180 days), founder absence (≤ 14 days) with pending-work snapshot, captured backup notification, 4-item checklist, acknowledgement (60 min) granting time-limited delegations, automatic intake restriction when unstaffed, `continuity_sweep` timer (ack timeout, expiry), founder restoration with summary; drill stamp.
  - Delegations route ownership and never widen permissions; `intake_control` is the only delegable founder control.
  - UI: HQ *Business continuity*; ops *Founder handover*.
  - CI: `scripts/ci/install-browsers.sh` (bounded retries for the Playwright apt step), apt retries for PostgreSQL, action-pin check (`.github/action-pins.txt`).
  - Resilience matrix and a fresh local load/soak run and backup drill (§8).
  - **No backup operator is staffed** (L16/L25); R10 still needs a drill with a real person.
- Next: B84 seven-day re-run (A/B/C × 3, identical seeds) and the 30-day controlled-clock rehearsal; then B85 closure.

**B56–B70 checkpoint (2026-12-16, closed):** every batch has local/CI evidence; B59 hosted half BLOCKED (BLK-001).
- Local counts: DB 865 assertions (0 failing files), unit 172 (+6 skipped, OSRM live), integration 140, E2E 36 Chromium.
- Report: `docs/execution/FINAL-REPORT-B56-B70.md`. Coverage: `docs/AUTOMATION-COVERAGE.md` (81/94 eligible steps automated locally, 0 on staging).
- Regenerate evidence: `scripts/with-db.sh npx tsx scripts/inventory/automation-inventory.ts`, then `npx tsx scripts/inventory/automation-coverage.ts`.
- Commands: `scripts/db-test.sh`; `npx vitest run tests/unit`; `scripts/with-db.sh npx vitest run --config vitest.integration.config.ts`;
  `npm run build && npm run test:e2e -- --reporter=line`; `scripts/check-migrations.sh`; `scripts/upgrade-test.sh`; `scripts/rehearsal/run.sh`.
- Restrictions unchanged: no hosted mutations, merges, production, real money/dispatch/screening, outreach or paid commitments.
- Next executable task: B71–B85 Wave 1 (B71 canonical traceability, B72 persona PARTIAL items), then B73 capacity-aware dispatch.

**B21–B35 checkpoint (2026-12-15, final for this program):**

| Wave | Batches | State |
|---|---|---|
| A | B27 recovery, B29 return billing, B24 revalidation | committed, CI green |
| B | B32 founder economics, B24 density simulation | committed, CI green |
| C | B23, B26, B28, B31, B30 | committed, CI green |
| D1 | B25 offline PWA | committed, CI green |
| D2 | B22 Supabase Auth adapter | committed, CI green |
| D3 | B33 reliability, backup drill, upgrade path | committed, CI green |
| E | B34 persona/a11y E2E (Chromium, Firefox and WebKit green in CI at e3e220e), B35 readiness gates, G49 operating day | committed, CI green |
| F | B21 reconciliation, statements, journal export, all docs, final report | committed |

**Local suite counts at this checkpoint:**
- DB: 532 assertions
- unit: 143
- integration: 61
- E2E: 20 (Chromium)

**After B36–B40:** DB 560, unit 150, integration 79, E2E 20.

**After B41–B55:**
- DB 642
- unit 154
- integration 90
- E2E 26 (Chromium full suite) plus the persona sweep for 13 pages
- CI supply-chain job added

See FINAL-REPORT, addendum B41–B55.

Final report: `docs/execution/FINAL-REPORT-B21-B35.md`.

**Completed (local/CI scope):** B01–B35, apart from the open items below.

**Open engineering items:** none without an external dependency. B36–B40 added the retention sweep, race safety, route-guard coverage and request correlation. B41–B55 added rate limits, CSP, privacy requests, the audit viewer, accessibility, outbox leases, pruning, FK indexes, supply-chain CI and the multi-wave rehearsal. See TEST-EVIDENCE for both programs.

**Records:**
- `IMPLEMENTATION-REGISTER.md`
- `REQUIREMENT-TRACEABILITY.md`
- `GAP-CLOSURE-REGISTER.md`
- `GOLDEN-SCENARIOS.md` (G01–G50)
- `PILOT-READINESS.md` (R01–R50, 10 gates)
- `TEST-EVIDENCE.md`
- `DECISION-REGISTER.md` (D-001–D-042)
- `BLOCKERS.md`

## Commands
```bash
npm ci
scripts/db-test.sh                                   # SQL suites (needs PostgreSQL 16 server binaries)
npx vitest run                                       # unit
npm run test:integration                             # golden integration (ephemeral seeded DB)
npm run build && npm run test:e2e                    # Playwright pilot day
scripts/with-db.sh npx next start -p 3000            # demo: http://localhost:3000, sign in with a synthetic email from /signin
```

## Next executable tasks
1. **Engineering:** none pending. PR #3 awaits review; merging needs separate authorization.
2. **Founder, recording evidence:**
   - Record CI evidence for R01, R04, R05 and R08 in `/app/readiness`, then decide the `local_development` gate.
   - Do the same for `integrated_demo` (R30, R32, R34, R35, R48).
3. **Founder, merchant discovery:** publish the privacy and retention policy (R24). Then run founder-led merchant discovery (10 interviews, 3 price conversations, 3 written commitments). Use `docs/MERCHANT-DISCOVERY.md`, with no outreach automation.
4. **When BLK-001 clears:**
   - diff the hosted schema against `supabase/migrations`;
   - apply to a staging branch;
   - configure `AUTH_MODE=supabase`;
   - run G01–G50 on staging (R09, R49);
   - run the backup drill against staging (R07).
5. **Providers (sandbox only):** routing (OSRM), payments/payouts, screening and notifications (R31, R45–R47).
6. **Human UAT:** `docs/UAT-HANDBOOK.md`.

## Restrictions in force
- No hosted DB changes, no deploy, no merge.
- No live dispatch, payments, payouts or external communications.
- No paid commitments and no territory sales.
