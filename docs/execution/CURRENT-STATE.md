# Current state (B56): B01–B69 reconciled

As of branch `claude/relaygrid-b56-b70` on 2026-12-15. Everything here is **local or CI evidence**. There is no hosted staging (BLK-001, retried read-only on 2026-12-15: still "permission denied"). No item is VERIFIED_STAGING, and no money, dispatch, screening or message is real.

Requirement-level traceability stays in REQUIREMENT-TRACEABILITY.md, now extended to B69. Batch delivery is in IMPLEMENTATION-REGISTER.md, and automation is in AUTOMATION-INVENTORY.md (generated). This document is the cross-cut.

## 1. System at a glance (counted from a freshly migrated database and the tree)

| Layer | Count | Evidence |
|---|---|---|
| Migrations | 44 (append-only; earlier ones never rewritten) | `scripts/check-migrations.sh`, `scripts/upgrade-test.sh` (baseline 16 + 28 upgrade) |
| Public tables | 75, all with RLS (102 policies) | SQL `10_*`–`99_*`; RPC-only writes |
| Functions | 158 public RPCs, 110 `app_private` | grant hygiene: SQL tests, lint `99_b51` |
| App surface | 25 pages, 11 route handlers | route-guard coverage (UNIT), persona sweep (E2E) |
| Automation | 13 event subscriptions, 10 worker timers, 83 table triggers, 8 governed agents, 25 workflows (204 steps) | AUTOMATION-INVENTORY.md |
| Tests | 31 SQL files (851 assertions), 19 integration files (140), 21 unit files (172 + 6 skipped), 7 E2E specs (29 Chromium locally; Chromium, Firefox and WebKit in CI) | CI on every push; TEST-EVIDENCE.md |
| Rehearsals | multi-wave day (B53), seven-day A/B/C × 3 runs (B69), backup/restore drill, local load and soak (B68) | `docs/execution/evidence/*.json` |

## 2. Traceability by category

| Category | Implemented in | Status | Verification | Remaining dependency |
|---|---|---|---|---|
| Business requirements | Orders, pricing v2 (D-016), courier floors (B61), return billing (D-020/023), recurring (B67), merchant pipeline (B67) | IMPLEMENTED; pricing is a hypothesis | SQL 40/50/70/99_b61/99_b67; INT; seven-day rehearsal | Real merchant price validation (BLK-006) |
| Product features | 25 pages across 9 persona workspaces | IMPLEMENTED | E2E persona sweep, a11y (automated) | Human UAT |
| Persona requirements | owner, admin, dispatcher, finance, merchant owner/dispatcher, courier, fleet, customer; territory disabled | IMPLEMENTED | E2E x-personas, route-guard UNIT, SQL RLS | Manual assistive-technology UAT (L9) |
| Database objects | 75 tables, views, 268 functions | VERIFIED_CI | DB job: migrations + RLS + 851 assertions + FK lint | Hosted schema reconciliation (BLK-001) |
| Backend services | `src/server/services/*`, adapters (routing, payments, storage, notifications, inference) | VERIFIED_CI (local and simulated) | UNIT + INT | Real providers (BLK-003/004) |
| User interfaces | HQ (interventions, readiness), ops, finance, courier PWA, merchant, customer tracking | VERIFIED_CI | E2E 29 (+ cross-browser in CI) | Device field test (L7) |
| Automation jobs | 13 subscriptions, governed agents | AUTOMATED_LOCAL / AUTOMATED_SIMULATED_PROVIDER | each subscription has an end-to-end test (event → outbox → worker → effect); B56 added the missing `route.economics_deferred` test | Deployed worker (hosted) |
| Scheduled workers | `tick()`: expiry, recurring generation, pipeline sweep, delivery, heartbeat, alerts, retention, pruning, interventions | AUTOMATED_LOCAL | INT tick, reliability (B68), seven-day | Deployed worker; external uptime probe (L30) |
| Agent subscriptions | 8 agents, each subscribed to a real business event (B64), kill switch, budgets | AUTOMATED_LOCAL (deterministic brains) | INT wave-f-agent-subscriptions (11) | Live model evaluation and approved spend (L6) |
| Integrations | OSRM adapter (contract-verified on a synthetic graph, B60), provider callbacks (B66), Supabase auth/storage adapters | SIMULATED or contract-verified | INT wave-c, provider-callbacks; `osrm-local-contract.json` | Real OSRM extract; contracted processors |
| Financial policies | double-entry ledger, settlement batches, screened and approved payouts (B66), refunds and reversal, disputes, reconciliation queue, return billing | VERIFIED_CI (simulated money) | SQL 50/99_b64/99_b69; INT provider-callbacks; seven-day (trial balance 0 every day) | Real processor (L17, BLK-003) |
| Operational controls | interventions with once-only escalation (B68/B69), continuity SOP, backup drill, retention, rate limits, CSP, audit | VERIFIED_CI | SQL 99_b68; INT wave-g-reliability; drill | Staffed backup operator (L16) |
| Tests | per-file isolated integration databases (B57); no skipped financial tests | VERIFIED_CI | CI history | — |
| Release evidence | TEST-EVIDENCE.md, evidence JSON, readiness R01–R50 (all `NOT_TESTED` for human verification) | IMPLEMENTED | `/app/readiness` | Independent human verification (BLK-002) |

## 3. Known limitations L1–L18 (reconciled; regression tests kept)

| L | Topic | Status now | Evidence | What is still open |
|---|---|---|---|---|
| L1 | Hosted authentication | Engineering closed: B22 adapter, fail-closed, no silent fallback to synthetic identities | UNIT auth, INT GoTrue double | Hosted project access (BLK-001) |
| L2 | Road-routing provider | Engineering closed: B23 quality classes; B60 OSRM adapter verified against the real engine (synthetic graph); far snaps are not road measurements | `osrm-local-contract.json` | San Antonio extract and deployment (R23) |
| L3 | Hosted private evidence storage | Engineering closed: B26 adapters, signed links, checksums | SQL 90, INT | Hosted bucket (BLK-001) |
| L4 | Payment, payout and screening providers | Simulated provider seams. B66: inbox, parking and replay, refund reversal, payout controls | INT provider-callbacks (11) | Contracts (BLK-003/004) |
| L5 | Capture-only notifications | Unchanged by mandate: consent and duplicate prevention in place | INT notifications; reliability retry/dead | Provider plus consent review (NO-GO) |
| L6 | Live AI model evaluation | Governed adapter with budgets (B30); deterministic by default | INT agents | Approved inference spend and evaluation set |
| L7 | Offline courier experience | Closed: B25 PWA; conflicts now recorded durably (B68) | E2E offline (Chromium); INT reliability | Real-device field test |
| L8 | Return billing | Closed in engineering (D-023, `return-billing-v1`); B69 fixed the reconciliation false positive for returns | SQL 70, 99_b69 | Counsel review of merchant terms |
| L9 | Accessibility and manual verification | Automated WCAG 2.2 AA in three engines | E2E | Manual assistive-technology UAT |
| L10 | Failed-order replanning | Closed (B27) | SQL 70; INT G30/G31 | — |
| L11 | Operating expense assumptions | Closed in engineering (B32 versioned assumptions; B63 scenario grid) | SQL, `founder-scenarios.json` | Real invoices |
| L12 | Route economic targets | Partially met: B61 floors are authoritative; B62 density. **B69: about 2.3 deliveries/h and 20–23% empty miles in all models** | `density-before-after.json`, seven-day | Capacity-aware batching (L32); real routes |
| L13 | Cross-browser execution | Firefox and WebKit in CI; Chromium only locally | CI | — |
| L14 | Load and operational performance | B68: local load and 60 s soak measured; not hosted capacity (L30) | `load-local.json` | Hosted measurement |
| L15 | Retention enforcement | Sweep implemented, off by default, R24-gated | SQL 99_b46; INT | Published R24 policy; deployed worker |
| L16 | Backup operator | Explicit in the system (B68 continuity item, escalation says nobody is staffed); not staffed | SQL 99_b68 | A named backup operator (founder) |
| L17 | Simulated financial statements | Unchanged: statements and exports are labelled simulated | INT provider-callbacks | Real processor |
| L18 | Workspace navigation authorization | Closed (B48 soft-navigation defect fixed; guard per route layout) | UNIT route-guard; E2E | — |

Later limitations L19–L33 are in KNOWN-LIMITATIONS.md. B69 added L31 (rehearsal scope), L32 (wave dispatch caps throughput) and L33 (WF10 SLA versus daily settlement).

## 4. Blockers BLK-001 – BLK-006

| BLK | Status | Note |
|---|---|---|
| BLK-001 Hosted Supabase access | **Open**: read-only `list_tables` retried 2026-12-15, "You do not have permission" | Blocks hosted auth, storage, staging and every VERIFIED_STAGING claim |
| BLK-002 Independent security, legal and insurance certification | Open | Production, live dispatch and real money stay NO-GO |
| BLK-003 Payment processor and payout provider | Open | Simulated provider only; no paid commitments |
| BLK-004 Background-check provider | Open | Screening stays `SIMULATED_*`, refused outside local |
| BLK-005 Return billing decision | **Resolved in engineering** (D-020/D-023, `return-billing-v1`); counsel review remains under BLK-002 | Kept resolved: the B69 rehearsal ran returns and redeliveries end to end |
| BLK-006 Pricing v2 validation with real merchants | Open | Every rehearsal quote was viable at pilot pricing; that is simulation, not merchant evidence |

**Additional outstanding dependencies:**
- a deployed worker plus an external uptime probe (L30);
- an OSRM San Antonio extract (R23);
- a named backup operator (L16);
- founder decisions D-047 (courier $20 per working hour versus per engaged hour) and L33 (settle on proof, or align the WF10 SLA).

## 5. Gaps fixed in B56

- `route.economics_deferred` had a subscriber (GUARDIAN) but no test. Added an end-to-end test: a real operations revalidation defers the route, the event is emitted, the worker delivers it, and a governed GUARDIAN run follows.
- The automation inventory is now generated from the database and worker source (`scripts/inventory/automation-inventory.ts`), so it cannot drift from the code.
