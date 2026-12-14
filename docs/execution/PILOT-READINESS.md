# San Antonio pilot readiness (B20)

This document mirrors `public.readiness_items` R01–R30. The DB register is the system of record.
- Every item there is seeded `NOT_TESTED`.
- A PASS needs evidence of at least 20 characters, a named verifier and a timestamp (DB constraint `readiness_pass_requires_evidence`). The constraint was verified by `tests/db/60_b13_b20_platform.sql`.
- The assessments below are engineering evidence for a human verifier to record in `/app/readiness`. They are **not** recorded as PASS in any database.

Statuses: PASS · FAIL · BLOCKED · NOT_TESTED · NOT_APPLICABLE. A "local" scope means verified only in local/CI databases; an item worded for hosted is never PASS on local evidence.

| Code | Item | Status | Evidence / reason |
|---|---|---|---|
| R01 | RLS on every public table; anon has no table privileges | PASS (local) | CI `database` job: grant-hygiene assertions in `20_b02_closure.sql` (no table INSERT/UPDATE/DELETE to anon/authenticated; explicit anon function allowlist, D-017) |
| R02 | MFA (aal2) enforced for privileged actions on hosted auth | BLOCKED | Enforced in DB (`assert_privileged_session`, tested locally); hosted auth not reachable (BLK-001) |
| R03 | Service-role key server-only | NOT_TESTED | No hosted keys exist; local adapter uses DB roles, no key. Verify on first hosted deploy |
| R04 | Cross-tenant isolation suite passing in CI | PASS (local/CI) | CI `database` + `app` jobs green on `abe36a7`; G15 evidence list |
| R05 | HQ cross-org access scoped, time-boxed, audited | PASS (local) | `20_b02_closure.sql` (D-005) |
| R06 | Hosted migrations applied with drift check | BLOCKED | BLK-001; hosted apply is NO-GO |
| R07 | Backups/PITR verified by restore drill | NOT_TESTED | No hosted project access; runbook drafted (`docs/RUNBOOKS.md`) |
| R08 | Audit log append-only and retained | PASS (local) for append-only; retention NOT_TESTED | append-only triggers tested in `10_rls_foundation.sql`; retention policy undecided |
| R09 | G01–G20 against hosted staging | NOT_TESTED | All 20 run locally (`GOLDEN-SCENARIOS.md`); no staging |
| R10 | Exception SLAs staffed with on-call owner | NOT_TESTED | Founder-only operation; SLA timers implemented (`exceptions.due_at`) |
| R11 | Outbox worker deployed with dead-letter alerting | NOT_TESTED | Worker + dead-letter implemented and tested locally; not deployed; no alerting |
| R12 | Founder daily run-book rehearsed for a full day | NOT_TESTED | SOP drafted; not rehearsed |
| R13 | Ledger/settlement reconciliation on staging data | NOT_TESTED | Balanced-ledger assertions pass locally (G01, G03, G05, G10, G14) |
| R14 | Payment processor in test mode with signed webhooks | BLOCKED | No processor contracted (NO-GO paid commitments); simulated provider only |
| R15 | Payout provider in test mode; 1099 data | BLOCKED | Same as R14 |
| R16 | Pricing v2 validated with ≥3 merchant conversations | NOT_TESTED | v2 is a simulation-derived hypothesis (D-016); NO-GO external comms |
| R17 | Background-check provider (no synthetic on hosted) | BLOCKED | No provider contracted; synthetic verification refused unless `allow_synthetic_verification` |
| R18 | Courier insurance verification process | NOT_TESTED | Fields and gates exist; no documented real-world process test |
| R19 | Courier agreement reviewed by counsel | BLOCKED | Requires counsel (BLK-002) |
| R20 | Courier floors (excl. tips) on real offers | NOT_TESTED | Enforced and tested on simulated offers; no real offers |
| R21 | Merchant terms reviewed by counsel | BLOCKED | BLK-002 |
| R22 | Anchor merchant completes onboarding end-to-end | NOT_TESTED | Synthetic merchants only |
| R23 | Entity, EIN, commercial auto/cargo insurance | BLOCKED | Founder action |
| R24 | Privacy + retention policy published | NOT_TESTED | Tracking payload is PII-free (tested); no published policy |
| R25 | Hosted environment within free/low-cost tiers | BLOCKED | Hosted deployment deferred (D-008) |
| R26 | Error monitoring + uptime checks | NOT_TESTED | Not configured |
| R27 | Production secrets in managed store; rotation | NOT_TESTED | `.env.example` documents names only |
| R28 | Agent kill switch + forbidden-action guard on hosted | NOT_TESTED | PASS locally (G18, killed run); hosted not available |
| R29 | Live-model agent mode evaluated | NOT_TESTED | Agents run simulated brains only; live mode not built |
| R30 | Tracking links + notifications verified (capture mode) | PASS (local) | `60_…sql` tracking/feedback/notifications; G01 integration + E2E anonymous tracking |

Totals: 6 PASS (local), 0 FAIL, 10 BLOCKED, 14 NOT_TESTED, 0 NOT_APPLICABLE.

**Mandate category mapping.**
- Mobile usability and accessibility: NOT_TESTED. The UI uses labelled controls, role-based flash regions and responsive grids, but no audit has been run.
- Performance: NOT_TESTED. No load test.
- Architecture, database, auth, persona authorization, pricing, route feasibility, courier economics, dispatch integrity, custody, exception recovery, reconciliation and AI governance: covered locally by the suites in `TEST-EVIDENCE.md`.

## Economics (B13 simulation, deterministic seed 42)

**All values below are SIMULATED from assumptions** (`src/domains/simulation/sim.ts`, `DEFAULT_SCENARIO`): 22 operating days, 70% scheduled routes, 5 loaded miles per order, $0.32/mi vehicle cost and $1,200/mo fixed overhead.

| Scenario (v2 policies unless noted) | Revenue/mo | Courier comp | Contribution | Op. profit | Founder total income* | Courier est. net/h |
|---|---|---|---|---|---|---|
| 45/day, mixed (default) | $17,278 | $10,806 | $5,020 | $3,820 | $5,730 | $21.96 |
| 45/day, **v1 (retired)** | $13,129 | $13,420 | −$1,538 | −$2,738 | $2,365 | $28.18 |
| 10/day | $3,636 | $2,285 | $1,048 | −$152 | $313 | $21.96 |
| 15/day | $5,510 | $3,443 | $1,605 | $405 | $1,015 | $22.10 |
| 25/day | $9,764 | $6,153 | $2,785 | $1,585 | $2,376 | $21.94 |
| 70/day | $27,285 | $17,043 | $7,942 | $6,742 | $9,125 | $22.01 |
| 100/day | $39,579 | $24,761 | $11,472 | $10,272 | $13,204 | $21.99 |
| Founder-only, 25/day demand | $5,828 | $3,205 | $2,135 | $935 | $4,140 | $21.75 |
| Fuel cost ×1.5 | $17,278 | $10,854 | $4,972 | $3,772 | $5,690 | $20.20 |
| On-demand heavy (30% scheduled) | $15,835 | $11,881 | $2,625 | $1,425 | $3,198 | $22.26 |

\* Founder total income = founder driving pay + owner distribution capacity (operating profit). The two are never double-counted.

- **Break-even:** 12 deliveries/day (mixed), 11/day (founder-only).
- **Founder income target ($6,500/mo):** about 50 deliveries/day. At the assumed 5.6 orders per merchant per day, that is about 9 merchants. **Founder-only operation never reaches it** (capacity bound).
- **Unmet KPI targets at the default (honest findings):**
  - deliveries per courier hour is below 3;
  - deadhead is 27%, above the 20% cap;
  - routes with positive contribution are 99%, not 100%;
  - capacity shortage is flagged at 45/day.
- Courier floors hold in every scenario (est. net ≥ $20/h before tips). Tips are excluded from floor evaluation.
- The 70/18/12 split remains a simulation hypothesis only (D-002). It is not active anywhere.

## Independent GO / NO-GO decisions

| Stage | Decision | Basis |
|---|---|---|
| Local development | **GO** | All suites green locally and in CI |
| Integrated demonstration (synthetic data, local) | **GO** | E2E pilot day passes through the UI; every screen reads live DB records; simulated values labelled |
| Hosted staging | **NO-GO** | BLK-001 (no hosted access); R06/R25 blocked |
| User acceptance testing | **NO-GO** | Needs hosted staging and a real merchant participant (R22) |
| Controlled pilot (real orders) | **NO-GO** | R14/R15/R17/R19/R21/R23 blocked; pricing unvalidated (R16) |
| Production launch | **NO-GO** | All of the above plus monitoring, backups, secrets (R07/R26/R27) |
| Territory commercialization | **NO-GO** | D-003; legal/commercial review not started; licensing remains disabled |
