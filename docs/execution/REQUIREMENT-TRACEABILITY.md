# Requirement traceability (B01–B69)

## Reading this document

Every original requirement group keeps its identifier. Nothing is dropped by reclassification. Status uses the mandate vocabulary:
NOT_IMPLEMENTED · PARTIALLY_IMPLEMENTED · IMPLEMENTED · SIMULATED · VERIFIED_LOCAL · VERIFIED_CI · VERIFIED_STAGING · BLOCKED_EXTERNAL · NOT_TESTED.

- **VERIFIED_CI** means the GitHub Actions `database` and `app` jobs executed the named tests on the branch.
- **No requirement is VERIFIED_STAGING.** No hosted staging exists (BLK-001).
- **Business owners:**
  - F = founder
  - E = engineering
  - O = operations
  - Fin = finance

**Test abbreviations:**
- SQL `NN` = `tests/db/NN_*.sql`
- UNIT = `tests/unit/*`
- INT = `tests/integration/*`
- E2E = `tests/e2e/*`

## B01–B20 (baseline, PR #1 and #2)

| Req | Description | Implementation | Owner | Missing | DB objects | Services | Routes | Personas | Tests | External dependency | Status | Closure criteria |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B01/B02 SEC | RLS foundation, grant hygiene, last-owner protection, scoped HQ access, coverage-only customer surface | RLS on every table, RPC-only writes, anon allowlist (D-017), D-004/D-005/D-006 | E | Independent security review | `app_private.*` helpers, `hq_access_grants`, `check_service_availability` | — | `/`, `/signin` | all | SQL 10, 20 | BLK-002 | VERIFIED_CI | External review signs off (R01, R04, R05) |
| B03 BRAND | Tokens, prelaunch landing, consented interest capture | `design/tokens.css`, landing, `submit_merchant_interest` | F | — | `merchant_interest` | — | `/` | anon | SQL 60, E2E pilot | — | VERIFIED_CI | — |
| ID-01..06 (B04) | Invitations, membership admin, suspension, MFA gate, persona workspaces, outbox | Implemented; hosted adapter added in B22 | E | Hosted identity provider | `invitations`, `memberships`, `my_workspaces`, `outbox` | `identity.ts` | `/app`, `/signin`, `/auth/*` | all | SQL 30, 96; INT identity | BLK-001 | VERIFIED_CI (local adapter); hosted NOT_TESTED | G21–G23 on hosted staging (R02) |
| ORD-01..07 (B05) | Order lifecycle, idempotent create, batch/CSV, customer orders, recurring, amendments | Implemented | E | — | `delivery_orders`, `order_events`, `amend_order`, `create_orders_batch` | `operations.ts`, `domains/orders/csv.ts` | `/app/merchant`, `/app/customer` | merchant, customer | SQL 40; INT G01/G02/G04/G49; E2E | — | VERIFIED_CI | — |
| PRC-01..05 (B06) | Versioned pricing and compensation, immutable quotes, viability gate | v2 active (D-016) | F | Merchant price validation | `pricing_policies`, `order_quotes` | `domains/pricing` | `/app/merchant` | merchant | UNIT pricing; SQL 40 | BLK-006 | VERIFIED_CI (hypothesis) | R16, R36 PASS with production evidence |
| CAP-01..04 (B07) | Courier profiles, verification, availability, capacity reservations | Implemented | O | Real screening | `courier_profiles`, `courier_availability`, `capacity_reservations` | — | `/app/courier`, `/app/fleet` | courier, fleet | SQL 50, 90 (G38) | BLK-004 | VERIFIED_CI | R17, R46 |
| RTE-01..04 (B08) | Constraint-aware planning | Implemented; quality classes in B23 | E | Road-network provider in production | `routes`, `route_stops`, `create_route_plan` | `planRoutes`, `planTerritory` | `/app/ops` | ops | UNIT routing-dispatch; SQL 50; INT | Provider choice (OSRM is self-hostable at no cost) | VERIFIED_CI (approximate) | R31 with staging evidence |
| DSP-01..06 (B09) | Floor-checked offers, accept race safety, free rejection, reassignment | Implemented | O | Live dispatch | `route_offers`, `accept_offer`, `courier_candidates` | `dispatchRoute`, `rankCouriers` | `/app/ops`, `/app/courier` | ops, courier | SQL 50 (G06–G08, G12, G16) | — | VERIFIED_CI | Controlled pilot gate |
| CUS-01..05 (B10) | Custody events, PIN, evidence gates | Implemented; private storage in B26 | O | — | `custody_events`, `issue_delivery_pin` | `evidence.ts` | `/app/courier` | courier | SQL 50, 90; INT G10/G11 | — | VERIFIED_CI | — |
| EXC-01..05 (B11) | Exceptions, SLA, recovery, returns | Implemented; recovery in B27 | O | Staffed on-call | `exceptions`, `order_recoveries` | `domains/recovery` | `/app/ops` | ops | SQL 50, 70; INT G10, G30, G31 | Staffing (R10) | VERIFIED_CI | R10 |
| LED-01..06 (B12) | Double-entry ledger, settlement, tips, batches, reversal, accounting export | Implemented (simulated money); export and statements exposed in B21 | Fin | Real processor | `journal_entries`, `journal_lines`, `export_journal`, `merchant_statement` | — | `/app/finance`, `/app/finance/export`, `/app/merchant/statement` | finance, merchant | SQL 50, 98; INT G01/G03/G49; E2E B21 export | BLK-003 | VERIFIED_CI (simulated) | R13, R45 on staging |
| SIM-01..04 (B13) | Digital twin, break-even, sensitivity | Implemented | F | — | `simulation_runs` | `domains/simulation` | `/app/simulator` | founder | UNIT sim | — | VERIFIED_CI (SIMULATED outputs) | — |
| VER-01..03 (B14) | CI verification | DB and app jobs; upgrade path; backup drill; cross-browser | E | — | — | `.github/workflows/ci.yml` | — | — | CI | — | VERIFIED_CI | — |
| AGT-01..05 (B15) | Governed agents | Implemented; inference adapter in B30 | E | Live-model evaluation | `agent_runs`, `agent_registry`, `agent_instruction_versions`, `inference_budgets` | `agents.ts`, `adapters/inference.ts` | `/app/agents` | HQ | SQL 60, 90; INT G18, G40–G42 | Inference spending approval | VERIFIED_CI (deterministic fallback) | R29, R48 |
| CRM-01..04 (B16) | Interest capture, pipeline, onboarding status | Implemented (no outbound) | F | — | `prospects`, `merchant_onboarding_status` | — | `/app/crm` | HQ | SQL 60 | NO-GO outreach | VERIFIED_CI | — |
| CX-01..04 (B17) | Tracking links, feedback, saved addresses, notifications | Implemented; consent in B31 | O | Delivery channel provider | `tracking_links`, `notification_*` | `notifications.ts` | `/track/[token]`, `/app/customer` | customer, anon | SQL 60, 90; E2E | NO-GO external comms | VERIFIED_CI (capture only) | R47 |
| NET-01..03 (B18) | Network intelligence | Implemented | F | — | — | `domains/network` | `/app/network` | HQ | UNIT sim-agents-network | D-003 | VERIFIED_CI | — |
| FND-01..04 (B19) | Founder command center | Implemented | F | — | `command_center`, `fixed_costs` | — | `/app/hq` | HQ, founder | SQL 60; INT; E2E | — | VERIFIED_CI | — |
| CERT-01..03 (B20) | Readiness R01–R30 | Extended in B35 | F | Human verification | `readiness_items` | — | `/app/readiness` | HQ | SQL 60, 98 | Human verifier | VERIFIED_CI (register); items per PILOT-READINESS | Items recorded by a named verifier |

## B21–B35

| Req | Description | Implementation | Owner | Missing | DB objects | Services | Routes | Personas | Tests | External dependency | Status | Closure criteria |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B21 | Reconciliation and gap closure | This document, GAP-CLOSURE-REGISTER; statements and journal export closed | E | — | `merchant_statement` | `domains/orders/csv-out.ts` | `/app/merchant/statement`, `/app/finance/export` | merchant, finance | SQL 98 (B21); UNIT csv-out; E2E readiness | — | VERIFIED_LOCAL (CI pending on final push) | — |
| B22 | Hosted auth adapter: fail-closed configuration, JWT verification (HS256/ES256/RS256), session gate, MFA, recovery, org switching | Implemented | E | A hosted project to run against | `identity_events`, `session_gate`, `record_identity_event` | `adapters/supabase-auth.ts`, `services/identity.ts` | `/auth/*`, `/signin` | all | UNIT supabase-auth, env-auth-mode; INT G21–G23 (GoTrue double); SQL 96 | BLK-001 | VERIFIED_CI (contract); hosted NOT_TESTED | G21–G23 pass on staging |
| B23 | Routing quality classes PROVIDER_VERIFIED / ROAD_NETWORK_LOCAL / APPROXIMATE / SIMULATED / UNAVAILABLE | Implemented; OSRM adapter optional through `OSRM_URL` | E | Verified road measurements | `routes.route_quality`, `record_route_quality` | `adapters/routing.ts` | `/app/ops` | ops | UNIT routing-adapters; INT G24 | Provider | VERIFIED_CI | R31 |
| B24 | Density and dispatch economics (courier net excludes tips; $2/5 mi regression kept) | Implemented | F | Real-route evidence | `routes.economic_status`, `revalidate_route_economics` | `domains/economics`, `dispatchRoute` | `/app/ops`, `/app/economics` | ops, founder | SQL 70 (G26); UNIT founder-economics (G25) | — | VERIFIED_CI (SIMULATED density) | R38–R41 with production evidence |
| B25 | Offline courier PWA with seven sync states and a 72 h window | Implemented | E | Field test on real devices | `courier_sync_receipts`, `apply_offline_transition` | `domains/offline/queue.ts`, `courier-sync.ts`, `public/sw.js` | `/app/courier`, `/api/courier/sync` | courier | UNIT offline-queue; SQL 95; INT; E2E wave-d-offline (G27, G28) | — | VERIFIED_CI (Chromium) | R32; UAT U05–U07 |
| B26 | Private evidence storage: signed links, resumable upload, checksum | Implemented; local and Supabase Storage adapters | E | Hosted bucket | `evidence_objects` | `adapters/storage.ts`, `evidence.ts` | `/api/evidence` | courier, ops | UNIT storage-adapters; SQL 90; INT G29 | BLK-001 | VERIFIED_CI (local store) | R33 on staging |
| B27 | Failed-order replanning (L10) | Implemented | O | — | `order_recoveries` | `domains/recovery` | `/app/ops` | ops | SQL 70; INT G30, G31 | — | VERIFIED_CI | R34 |
| B28 | Payments, payouts, screening adapters | Simulated provider plus sandbox seams; screening never shown as completed | Fin | Contracted providers | `payment_intents`, `payout_instructions`, `screening_checks` | `adapters/payments.ts` | `/api/webhooks/payments` | finance | UNIT payments-adapters; SQL 90; INT G36–G38 | BLK-003, BLK-004 | SIMULATED | R45, R46 |
| B29 | Return billing A–F (D-020) | Implemented | F | Merchant agreement sign-off | `return_billing_*`, `merchant_agreements`, `return-billing-v1` | — | `/app/finance` | finance, merchant | SQL 70 (G32–G35, G43) | Counsel (BLK-002) | VERIFIED_CI | R35 |
| B30 | Eight governed agents with event matrix, instruction versions, budgets | Implemented; deterministic fallback by default | E | Approved inference spending | `agent_event_routes`, `agent_instruction_versions`, `inference_budgets` | `adapters/inference.ts`, `agents.ts` | `/app/agents` | HQ | UNIT inference-adapter; INT G40–G42 | NO-GO unauthorized inference | VERIFIED_CI (fallback) | R48 |
| B31 | Notifications: templates, consent, duplicate prevention | Implemented (capture mode) | O | Delivery provider | `notification_templates`, `notification_consents`, `notification_deliveries` | `notifications.ts` | — | customer | SQL 90; INT G39 | NO-GO external comms | VERIFIED_CI (capture) | R47 |
| B32 | Founder economics: assumption versions, reconciliation, sensitivity | Implemented | F | Real invoices and ledger data | `financial_assumption_versions` | `domains/economics/founder.ts` | `/app/economics`, `/app/economics/export` | founder | UNIT founder-economics (G44–G47); SQL 80 | — | VERIFIED_CI (SIMULATED) | R42–R44 |
| B33 | Reliability: health and readiness, logs, correlation ids, heartbeats, alerts, dead letters, backup/restore drill, upgrade path | Implemented | E | Deployed worker and hosted PITR | `worker_heartbeats`, `ops_alerts`, `health_snapshot` | `log.ts`, `health.ts`, `worker.ts` | `/api/health`, `/api/ready`, `/app/health` | ops, HQ | SQL 97; UNIT log; INT reliability; E2E reliability; `backup-drill.sh` (G48); `upgrade-test.sh` | BLK-001 | VERIFIED_CI | R07, R11 on staging |
| B34 | Persona E2E: 9 personas × 5 viewports, WCAG 2.2 AA (automated), keyboard, reduced motion, route guard, cross-browser | Implemented | E | Human UAT | — | `workspaces.routeAllowed`, `proxy.ts` | all `/app/*` | all 9 | E2E x-personas (Chromium locally; Firefox/WebKit in CI) | Human testers | VERIFIED_CI (automated); human NOT_TESTED | UAT-HANDBOOK sign-off |
| B35 | R31–R50 readiness, provenance, 10 GO/NO-GO gates | Implemented | F | Recorded evidence | `readiness_gates`, `readiness_gate_decisions`, `record_readiness_evidence`, `record_gate_decision` | — | `/app/readiness` | HQ | SQL 98 (G50); E2E readiness (G50) | Human verifiers | VERIFIED_LOCAL (CI pending on final push) | Gates decided by a named approver |
| B36 | Evidence retention sweep: database-first purge, once per day, off by default, R24-gated switch | Implemented | O | R24 policy; deployed worker | `evidence_retention_runs`, `claim_evidence_retention_run`, `set_evidence_retention_sweep` | `services/evidence.ts`, `worker.ts` | — | HQ | SQL 99_b36; INT wave-e-retention | R24, R11 | VERIFIED_CI |
| B37 | Race safety: idempotent create, double accept, double settle, duplicate provider callbacks, concurrent outbox workers | Implemented (one defect fixed) | E | Staging load test | `apply_payment_transition`, `apply_payout_event` (lock first) | `worker.ts` | `/api/webhooks/payments` | — | INT wave-e-concurrency | Staging | VERIFIED_CI |
| B38 | Route-guard coverage for every page and handler | Implemented | E | — | — | `workspaces.ts` | all | all | UNIT route-guard-coverage | — | VERIFIED_CI |
| B39 | Request correlation across database, worker and logs | Implemented | E | Hosted log drain | `audit_events.correlation_id`, stamping triggers | `context.ts`, `db.ts`, `log.ts` | all | — | SQL 99_b39; INT wave-e-correlation | — | VERIFIED_CI |
| B40–B55 | Hardening: rate limits, CSP, privacy, retention panel, audit viewer, a11y and soft-navigation guard, outbox lease, pruning, FK indexes, supply chain, multi-wave rehearsal, persona sweep | Implemented (see IMPLEMENTATION-REGISTER B40–B55) | E | Hosted TLS; deployed worker | per register | per register | per register | all | per register | BLK-001 | VERIFIED_CI | — |
| B56 | Current-state reconciliation, generated automation inventory, missing subscription test | CURRENT-STATE.md, AUTOMATION-INVENTORY.md (`scripts/inventory/automation-inventory.ts`) | E | — | — | — | — | — | INT wave-f-agent-subscriptions (deferred route) | — | VERIFIED_CI | Every subscription has an end-to-end test |
| B57 | Test integrity: per-file isolated integration databases; silent event loss fixed | `tests/integration/_isolate.ts` | E | — | — | worker | — | — | INT wave-f-event-consumption | — | VERIFIED_CI | — |
| B60 | OSRM adapter against the real engine; far snaps are not road measurements | `adapters/routing.ts` | E | San Antonio extract | — | routing | — | ops | INT G24; `osrm-local-contract.json` | OSRM deployment (R23) | VERIFIED_LOCAL (contract) | Real extract, measured routes |
| B61 | Database-authoritative courier floors at quote, offer, acceptance and material change | `offer_economics`, `accept_offer` | F | — | migration b61 | operations | `/app/ops` | courier, ops | SQL 99_b61; INT zz-multi-wave | — | VERIFIED_CI | — |
| B62 | Density before/after on identical demand | DENSITY-OPTIMIZATION.md | F | Real demand | — | planner | — | founder | `density-before-after.json` | — | SIMULATED | Pilot routes |
| B63 | Founder scenario grid, income-target requirements, zero-residual bridge | FOUNDER-ECONOMICS.md | F | Real invoices | — | `domains/economics` | `/app/economics` | founder | UNIT; `founder-scenarios.json` | — | SIMULATED | Pilot ledger |
| B64 | Every agent subscribed to a real business event | B64 migration, worker handlers | E | Live model evaluation | `agent_definitions.triggers` | worker | — | HQ | SQL 99_b64; INT wave-f-agent-subscriptions | Inference approval | VERIFIED_CI | — |
| B65 | Workflow OS WF01–WF25 with monitor and requeue | WORKFLOW-OS.md | E | Staging verification | `workflow_*` | — | `/app/hq` | HQ | SQL 99_b65; INT wave-f-workflows | BLK-001 | VERIFIED_CI | AUTOMATED_VERIFIED_STAGING needs staging |
| B66 | Provider callbacks (inbox, parking, replay, refund reversal, reconciliation queue) and payout controls | PROVIDER-INTEGRATIONS.md | Fin | Contracted providers | `provider_event_inbox`, `payment_ledger`, `payout_instructions` | webhook route | `/api/webhooks/payments`, `/app/finance` | finance | INT provider-callbacks (11); SQL 50 | BLK-003 | VERIFIED_CI (simulated provider) | Sandbox certification with a contracted processor |
| B67 | Recurring orders (timer-driven, versioned, holiday-aware) and evidence-derived merchant pipeline | RECURRING-ORDERS.md, MERCHANT-DISCOVERY.md | F/O | Real merchants | recurring, pipeline tables | worker timers | `/app/merchant`, `/app/crm` | merchant, HQ | SQL 99_b67_*; INT merchant-pipeline | BLK-006 | VERIFIED_CI | — |
| B68 | Interventions, failure injection, backup drill, local load and soak | BUSINESS-CONTINUITY.md | E/O | Staffed backup; hosted capacity | `interventions`, `courier_sync_conflicts` | worker, `db.ts` | `/app/hq` | HQ | SQL 99_b68; INT wave-g-reliability (9); drill; `load-local.json` | L16, L30 | VERIFIED_CI | Hosted measurement |
| B69 | Seven-day integrated rehearsal A/B/C; overrun reservation, return-close reconciliation and escalate-once defects fixed | SEVEN-DAY-REHEARSAL.md, `scripts/rehearsal/*` | F/E | Measured roads; real providers | migrations b69 ×3 | — | — | all | SQL 99_b69, 99_b68; `seven-day-*.json` (9 runs, 69/69 checks) | L31–L33 | VERIFIED_LOCAL (SIMULATED providers, APPROXIMATE distances) | Pilot with measured routes |

## Gap areas named by B21

| Area | Where it lives | Status |
|---|---|---|
| Invitations | `create_invitation`, `accept_invitation`, `revoke_invitation` (B04); hosted confirmation in B22 | VERIFIED_CI |
| Account lifecycle | suspension (`session_gate`), recovery, password, MFA enrolment (B22), last-owner protection (D-004) | VERIFIED_CI (local plus GoTrue double) |
| Merchant onboarding | CRM pipeline, `merchant_onboarding_status`, invitation (B16) | VERIFIED_CI; real anchor merchant NOT_TESTED (R22) |
| Courier onboarding | profile, verification, screening checks (B07/B28) | VERIFIED_CI; real screening BLOCKED_EXTERNAL |
| Fleet administration | fleet workspace, fleet couriers (B07) | VERIFIED_CI |
| Organization membership | memberships, org switching with audit (B22) | VERIFIED_CI |
| Order amendments | `amend_order` with version check (B05) | VERIFIED_CI |
| Recurring delivery | `upsert_recurring_schedule`, `generate_recurring_orders` (G04, G44) | VERIFIED_CI |
| CSV imports | all-or-nothing import with row errors (B05) | VERIFIED_CI |
| Multi-stop delivery | consolidated routes (G03), partial failure (G31) | VERIFIED_CI |
| Capacity management | reservations, release at completion (D-021) | VERIFIED_CI |
| Merchant statements | `merchant_statement`, `/app/merchant/statement` (closed in B21) | VERIFIED_CI |
| Customer refunds | dispute refund credit (`resolve_dispute`); simulated provider refund events (B28) | SIMULATED; processor refunds BLOCKED_EXTERNAL (BLK-003) |
| Exception handling | exceptions with SLA, recovery (B11/B27) | VERIFIED_CI |
| Accounting exports | `export_journal`, `/app/finance/export` (closed in B21) | VERIFIED_CI |
| Agent lifecycle | registry, enable/kill, instruction versions, reviews (B15/B30) | VERIFIED_CI |
| Operational alerts | 13 alert rules, acknowledgement, dead letters (B33) | VERIFIED_CI; deployed alerting NOT_TESTED (R11) |
| Network analytics | coverage, capacity balance, expansion gates (B18) | VERIFIED_CI |
| Abuse protection | DB rate limits on sign-in, recovery, interest, coverage, tracking, feedback, courier sync (B41) | VERIFIED_CI; edge limits NOT_TESTED (L19) |
| Browser security headers | nonce CSP, HSTS, COOP, frame-ancestors none (B42) | VERIFIED_CI |
| Data-subject rights | export, reviewed erasure with blockers, privacy page and queue (B43–B45) | VERIFIED_CI; legal review pending (L20) |
| Audit visibility | audit trail viewer with correlation search (B47) | VERIFIED_CI |
| Accessibility (WCAG 2.2 AA automated) | skip link, aria-current, outcome focus; persona sweep 13 pages × 5 viewports × 3 browsers (B48, B54) | VERIFIED_CI; manual assessment NOT_TESTED |
| Workspace isolation on soft navigation | per-route WorkspaceGuard (B48 defect fix) | VERIFIED_CI |
| Worker reliability | outbox leases, reclaim, SIGTERM drain, pruning (B49, B50) | VERIFIED_CI; deployed worker NOT_TESTED (R11) |
| Schema performance hygiene | every FK indexed, lint in CI (B51) | VERIFIED_CI |
| Supply chain | secret scan, lockfile sources, npm audit gate (B52) | VERIFIED_CI; action SHA pinning not done (L22) |
| Repeated operation | three-wave synthetic rehearsal, cross-wave invariants (B53) | VERIFIED_CI (SIMULATED); staging rehearsal NOT_TESTED (R12/R49) |

