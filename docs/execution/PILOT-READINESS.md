# San Antonio pilot readiness (B20, extended by B35)

This document mirrors `public.readiness_items` R01–R50 and `public.readiness_gates`. The DB register is the system of record.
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

### R31–R50 (B35)

Each item names the minimum evidence environment (`required_environment`).
- An assessment marked **(engineering)** is evidence a human verifier may record. It is not recorded in any database.
- Items needing `staging` or `production` cannot be satisfied by local or CI evidence (D-027).

| Code | Item | Needs | Assessment | Evidence / reason |
|---|---|---|---|---|
| R31 | Road routing quality verified | staging | NOT_TESTED | Quality classes and the OSRM adapter are tested with a double (G24); no provider is deployed |
| R32 | Offline courier workflow verified | ci | PASS (engineering, CI) | G27/G28 real-browser E2E, SQL 95, unit offline-queue, integration; human field test is UAT U05–U07 |
| R33 | Private evidence storage verified | staging | NOT_TESTED | Local store verified (G29, SQL 90); hosted bucket BLOCKED (BLK-001) |
| R34 | Failed-order replanning verified | ci | PASS (engineering, CI) | SQL 70, integration G30/G31 |
| R35 | Return billing implemented | ci | PASS (engineering, CI) | SQL 70 G32–G35, G43; D-023 |
| R36 | Merchant price acceptance verified | production | NOT_TESTED | No conversations recorded (MERCHANT-DISCOVERY) |
| R37 | Three merchant commitments verified | production | NOT_TESTED | None recorded; none fabricated |
| R38 | Courier compensation economics verified | production | NOT_TESTED | Simulated ≥ $20/h in every scenario; no real routes |
| R39 | Positive dispatch contribution verified | production | NOT_TESTED | Enforced before every offer (G26); no real routes |
| R40 | Empty mileage target verified | production | NOT_TESTED | 13% with the density policy (simulated); no real routes |
| R41 | Delivery density target verified | production | FAIL (simulation) | 2.58 deliveries/h simulated, below the 3/h target. Corrective action: scheduled batching and merchant mix during discovery |
| R42 | Founder income reconciled | production | NOT_TESTED | Simulated reconciliation (G46); no real ledger |
| R43 | Operating expenses verified | production | NOT_TESTED | One active assumption version (G47); no real invoices |
| R44 | Working capital adequacy verified | production | NOT_TESTED | Month-1 cash need is calculated (simulated); no real bank data |
| R45 | Payment and payout sandbox reconciliation | staging | BLOCKED | Simulated provider only (G36/G37); BLK-003 |
| R46 | Screening provider readiness | staging | BLOCKED | BLK-004; simulated screening never shown as completed |
| R47 | Notification consent and delivery readiness | staging | NOT_TESTED | Consent and duplicates verified in capture mode (G39); no provider; NO-GO comms |
| R48 | Agent governance and evaluation | ci | PASS (engineering, CI) for governance controls; evaluation NOT_TESTED | G40–G42, SQL 60/90; no recorded evaluation set run with a live model |
| R49 | Full operational rehearsal | staging | NOT_TESTED | G49 passes locally; it does not satisfy a staging rehearsal |
| R50 | Independent pilot launch approval | production | NOT_TESTED | Requires a named independent approver |

### GO / NO-GO gates (B35, `readiness_gate_status()`)

The **recorded** state of every gate is NO-GO: no gate decision exists in any database.

The "engineering view" column states what would happen if a verifier recorded the engineering evidence above.
- That evidence is only enough for the gates whose items all accept local or CI evidence.
- Even then, a GO still needs a recorded decision with a rationale and a commit.

| # | Gate | Required items | Recorded | Engineering view | Blocking |
|---|---|---|---|---|---|
| 1 | Local development | R01, R04, R05, R08 | NO-GO | **eligible once recorded** (CI evidence exists) | a verifier records the items, then a decision |
| 2 | Integrated demonstration (synthetic) | R30, R32, R34, R35, R48 | NO-GO | **eligible once recorded**, after gate 1 is GO | a verifier records the items, then a decision |
| 3 | Merchant discovery | R24 | NO-GO | not eligible | R24 privacy policy publication (production) |
| 4 | Pricing validation | R16, R36 | NO-GO | not eligible | founder-led price conversations |
| 5 | Hosted staging | R02, R03, R06, R07, R25, R26, R27, R31, R33 | NO-GO | not eligible | BLK-001 |
| 6 | Human UAT | R09, R11, R13, R28, R45, R46, R47, R49 | NO-GO | not eligible | staging plus providers (BLK-003/004) plus human testers |
| 7 | Controlled San Antonio pilot | R10, R12, R14, R15, R17–R23, R37, R44, R50 | NO-GO | not eligible | BLK-002/003/004, staffing, commitments, approval |
| 8 | Full San Antonio operations | R29, R38–R43 | NO-GO | not eligible | real-route evidence |
| 9 | Geographic expansion | R38–R44 | NO-GO | not eligible | gate 8 GO |
| 10 | Territory commercialization | R19, R21, R23, R50 | NO-GO | **refused in this version** (D-003, D-027) | superseding founder decision and counsel |

**R01–R30 engineering totals (unchanged since B20):** 6 PASS (local), 0 FAIL, 10 BLOCKED, 14 NOT_TESTED, 0 NOT_APPLICABLE.

**R31–R50 engineering totals:**
- 4 PASS (engineering, CI): R32, R34, R35, R48 (governance only).
- 1 FAIL (simulation): R41.
- 2 BLOCKED.
- 13 NOT_TESTED.

**Recorded in the database: 0 PASS.**

**Mandate category mapping.**
- Mobile usability and accessibility: automated suite VERIFIED_CI (B34: 9 personas × 5 viewports, axe WCAG 2.2 AA tags with no serious/critical violations, keyboard focus, reduced motion; Chromium, Firefox, WebKit). Manual assistive-technology testing NOT_TESTED (UAT U15–U17).
- Performance: page-level navigation timing recorded per persona and viewport (DOMContentLoaded < 3 s asserted). No load test (L14).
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
