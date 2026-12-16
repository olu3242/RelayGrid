# Test evidence

Each entry records the command, environment, result and commit. Results are pasted from actual runs, never inferred.

## Database (`scripts/db-test.sh`)
Environment:
- Ephemeral PostgreSQL 16 cluster with the Supabase shim (`tests/db/00_supabase_shim.sql`).
- All 16 migrations are applied in order to an empty database.
- Each test file gets its own cloned database.

| Date | Commit | Files | Assertions | Result |
|---|---|---|---|---|
| 2026-12-14 | d4206b6 | 10_rls_foundation | 29 | PASS |
| 2026-12-14 | (B02 closure) | 10, 20 | 61 | PASS |
| 2026-12-17 | 4b2693d + docs | 10, 20, 30, 40, 50, 60 | 283 | PASS |

Per file at 4b2693d: 10_rls_foundation 29 · 20_b02_closure 33 · 30_b04_identity 31 · 40_b05_b06_orders_pricing 49 · 50_b07_b12_operations 74 · 60_b13_b20_platform 67. The original 29 foundation assertions are unchanged.

- **Negative control (2026-12-14):** a deliberately broken assertion exits non-zero.
- **Concurrency checks (dblink, two sessions):**
  - Owner removal race: under READ COMMITTED the second removal is rejected after the first commits; under REPEATABLE READ it gets `could not serialize access`.
  - G12 accept race: the second acceptance blocks on the route lock, then is rejected ("offer is withdrawn").

## Unit (`npx vitest run`) — 74 passed / 74
flash 3 · money-geo 9 · pricing 19 · routing-dispatch 13 · sim-agents-network 30.

## Integration (`scripts/with-db.sh npx vitest run --config vitest.integration.config.ts`) — 29 passed / 29
- `golden.test.ts`: 17 tests covering the policy mirror, G01 in 11 steps, agents via the outbox, the killed agent, and G02.
- `scenarios.test.ts`: 12 tests covering G03, G10/G11, G04, G05 and G18.
- The integration suite seeds the same synthetic data as the demo (`supabase/seed/local_demo.sql`).

## End-to-end (`scripts/with-db.sh npx playwright test --trace off`) — 4 passed / 4
Requires `next build` first. The suite runs against `next start` with a seeded ephemeral DB and Chromium. It covers:
- landing page coverage check and consent-gated interest capture;
- auth redirect, and a merchant being denied HQ;
- G01 through the UI, merchant → ops → courier (photo gate) → finance → HQ → anonymous tracking and feedback;
- governance pages rendering live records.

## Static checks
`tsc --noEmit` is clean; `eslint .` is clean; `next build` succeeds.

## CI (GitHub Actions, `.github/workflows/ci.yml`)
| Commit | database job | app job (typecheck, lint, unit, build, integration, e2e) |
|---|---|---|
| abe36a7 | success | success |
| 4b2693d | see PR #2 checks | see PR #2 checks |

## Failures found and fixed during B04–B20
None of these fixes weakened or removed a test.
- **v1 pricing was unviable:** every standalone order had negative contribution. Fixed with pricing policy v2 (D-016), with a regression test.
- **Planner merged a far order:** fixed by adding a `maxRouteMinutes` constraint.
- **Flash messages lost:** a query param placed after the `#fragment` never reached the server. Fixed by `withFlash`, with a unit test.
- **Local sign-in could not read `auth.users` under service_role:** fixed with a scoped local lookup (D-022).
- **Session validation rejected fixture ids:** zod's strict UUID check rejected non-RFC-variant ids. Fixed with a uuid-shape regex.
- **Stale capacity reservation:** a route completed before its planned start kept blocking the courier at that start. Fixed per D-021.
- **Test helper offered unviable pay:** it offered the planner's conservative target pay, which the DB correctly refused. The helper now uses production RELAY pricing.

## B21–B35 (branch `claude/relaygrid-b21-b35`, 2026-12-15)

All counts below are pasted from local runs on the commit named, on an ephemeral PostgreSQL 16 cluster with the Supabase shim and the synthetic seed.

| Suite | Command | Result | Commit |
|---|---|---|---|
| SQL | `scripts/db-test.sh` | **532 assertions, 0 failing files** (23 migrations from empty) | 29437d9 |
| Unit | `npx vitest run` | **143 passed / 143** | 29437d9 |
| Integration | `scripts/with-db.sh npm run test:integration` | **61 passed / 61** | 29437d9 |
| E2E (Chromium) | `npm run build && npm run test:e2e` | **20 passed / 20** | cfaa869 |
| Upgrade path | `scripts/upgrade-test.sh` | ok: 16 baseline migrations (76da1e2, byte-identical) + 7 new; 54 baseline rows preserved unchanged | 646193e |
| Backup/restore drill | `scripts/backup-drill.sh` | ok: backup 124 ms, restore 1,201 ms, validate 1,013 ms; 68 tables / 1,017 rows; ledger 17 entries balanced; schema fingerprint equal (189 functions, 85 policies, 218 relations, 42 triggers); evidence refs 11 (1 verified, 10 not in source storage, reported, not passed) | evidence file records d45da28 (B33 work tree, committed as 2a81c84); re-run by CI on every push |
| Typecheck / lint / build | `npx tsc --noEmit`, `npm run lint`, `npm run build` | clean | cfaa869 |

The upgrade-path run predates the B21 statements migration (+1). CI re-runs it on every push.

### Per suite
**SQL assertions per file (rows with `t.ok`/`t.throws`):**

| File | Assertions |
|---|---|
| 10 | 21 |
| 20 | 33 |
| 30 | 31 |
| 40 | 49 |
| 50 | 74 |
| 60 | 67 |
| 70 | 60 |
| 80 | 14 |
| 90 | 86 |
| 95 | 23 |
| 96 | 13 |
| 97 | 22 |
| 98 | 31 |

Some assertions run in loops; the runner counts executed assertions (532).

**Unit tests per file:**

| File | Tests |
|---|---|
| csv-out | 3 |
| env-auth-mode | 3 |
| flash | 3 |
| founder-economics | 17 |
| inference-adapter | 8 |
| log | 3 |
| money-geo | 9 |
| offline-queue | 7 |
| payments-adapters | 4 |
| pricing | 19 |
| routing-adapters | 7 |
| routing-dispatch | 13 |
| sim-agents-network | 30 |
| storage-adapters | 8 |
| supabase-auth | 9 |

**Integration tests per file:**

| File | Tests |
|---|---|
| golden | 17 |
| scenarios | 19 |
| wave-c | 9 |
| wave-d-identity | 5 |
| wave-d-offline | 2 |
| wave-d-reliability | 3 |
| z-operating-day (G49) | 6 |

**E2E tests per spec:**

| Spec | Tests |
|---|---|
| pilot | 4 |
| wave-d-offline (G27, G28) | 2 |
| wave-e-readiness (G50, B21 exports) | 2 |
| wave-e-reliability | 2 |
| x-personas (9 personas + authorization) | 10 |

### Cross-browser persona suite (CI only; Firefox and WebKit are not installed locally)

| CI run | Firefox | WebKit |
|---|---|---|
| 861bd8e | 3 failed | 10 failed: "navigation interrupted" after sign-in. A test synchronization defect, fixed in aaa273f by waiting for the landing workspace |
| b256657 | 10 passed | 9 passed, 1 failed: Founder economics overflowed 133 px at 360 px and 103 px at 390 px. A real WebKit layout defect, under investigation |
| 29437d9 | 10 passed | same Founder overflow. The label-track fix did not resolve it; the diagnostic pointed at clipped nav links (false positive) |
| cfaa869 … e338ced | 10 passed | same Founder overflow. The diagnostics narrowed it to `label.col-span-2` (scrollWidth 456 from x = 37). Clipping the select and making labels flex columns did not help |
| **e3e220e** | **10 passed** | **10 passed**: `label:has(> select) { overflow-x: clip }` with an inset select focus ring. WebKit counts a select's longest option text toward the parent's scroll width |

### Tightened assertions
- **SQL 60 (B20 readiness).** The fixed count of 30 is scoped to R01–R30, because B35 appends R31–R50; "no item pre-marked PASS" now covers the whole register. The B20 PASS example now carries provenance (environment and commit), because B35 made PASS without provenance impossible. Both changes tighten the assertions; neither removes one.
- **Route guard text.** The guard reuses the existing "This workspace is not available to you" wording asserted by `pilot.spec.ts`. That test was not modified.

### Defects found by the new suites and fixed
- **Mobile overflow** on the HQ, founder, ops, fleet and finance workspaces at 360/390 px: fixed with a minmax grid and `min-w-0` cards.
- **Missing label** on the CSV file input (axe critical).
- **Merchant dispatcher could render the `/app/finance` shell:** fixed with the central route guard (D-028).
- **Reduced motion not honoured** for transitions: fixed globally (D-029).
- **Firefox/WebKit interrupted navigation** after sign-in: a test synchronization defect.
- **WebKit page widening** caused by a select's longest option on `/app/economics`: fixed at the label (e3e220e).

## B36–B40 (same branch, 2026-12-15)

Local runs on `275570f` (ephemeral PostgreSQL 16, synthetic seed). CI run 49539581059 on the same commit: both jobs green with identical counts, plus Firefox + WebKit 20/20:

| Suite | Result |
|---|---|
| SQL | **560 assertions, 0 failing files** (+20 in `99_b36_retention`, +8 in `99_b39_correlation`) |
| Unit | **150 / 150** (+7 `route-guard-coverage`) |
| Integration | **79 / 79** (+6 `wave-e-retention`, +7 `wave-e-concurrency`, +5 `wave-e-correlation`) |
| E2E Chromium | **20 / 20** |
| Upgrade path | ok: 16 baseline + 11 new migrations; 54 baseline rows unchanged |
| Typecheck / lint / build | clean |

### Defects found and fixed
- **B36, evidence purge order.** `runRetention` deleted bytes before `mark_evidence_purged` re-checked legal hold and open cases. A hold placed between the two would have lost held evidence. The sweep now asks the database first, per object, in one transaction. A failed delete rolls back and is retried the next day.
- **B37, provider-event replay race.** Five simultaneous deliveries of one capture event returned `200, 422, 422, 200, 200`. The 422 said "illegal payment transition CAPTURED -> CAPTURED" for an event that had already been applied. Money stayed correct: one capture, guarded by the state machine and the unique `(intent_id, provider_event_id)`. A provider would still have retried. Fixed by locking before the replay check (`20261221010000`); after the fix all five return 200 and one `CAPTURED` event is recorded.

### Mutation check (B38)
A temporary unowned page `/app/rogue` and an unchecked handler `/api/rogue` made 3 of 7 coverage tests fail. Both were removed and the suite is green again.

### Local latency (B37; recorded, not a load test)
40 order submissions at concurrency 10: p50 10 ms, p95 22 ms, max 28 ms. Same machine as the database, no network.

## B41–B55 (same branch, 2026-12-15)

Local runs on `64ecbce` (ephemeral PostgreSQL 16, synthetic seed):

| Suite | Result |
|---|---|
| SQL | **642 assertions, 0 failing files** (+17 `99_b41`, +29 `99_b43`, +7 `99_b46`, +16 `99_b49`, +12 `99_b50`, +2 `99_b51`) |
| Unit | **154 / 154** (+3 `csp`, +1 route-guard B48) |
| Integration | **90 / 90** (+4 `wave-e-rate-limits`, +3 `wave-e-worker-shutdown`, +4 `zz-multi-wave`) |
| E2E Chromium | **26 / 26** full suite at 05cb5be; persona sweep 14 / 14 at 64ecbce |
| Upgrade path | ok: 16 baseline + 17 new migrations; 54 baseline rows unchanged |
| Supply chain | secret scan, lockfile sources (548 packages), `npm audit` 0 vulnerabilities; mutation-checked |
| CI | run 49550302246 on 64ecbce: all three jobs green. DB 642, unit 154, integration 90, E2E Chromium 28, Firefox + WebKit 28 (persona sweep incl. the new pages), upgrade path ok, supply chain ok (0 vulnerabilities) |

### Defects found and fixed
- **B48, soft-navigation route guard.** The workspace guard lived in the shared `/app` layout. App Router does not re-render that layout, or a template, on client-side navigation, so a customer reached the shells of 9 foreign workspaces. Data stayed RLS-scoped, and 4 pages refused on their own. The guard is now a per-route layout. A probe found the defect, and an E2E regression now covers it.
- **B49, stranded outbox events.** Claimed events had no lease, so a worker that died mid-batch left them in `processing` forever. Claims are now leased and reclaimed.
- **B53, vacuous G49 assertion.** The "outbox drained" check queried a non-existent column under a role without read access and swallowed the error, so it always passed. It now checks for real, and passes.
- **B53, suite order.** The default vitest ordering ran failed or slow files first, so one failure cascaded through the shared database. A path-order sequencer fixes this.
- **B43/B44, erased account reactivation.** `set_account_status` could reactivate an erased profile. The `profiles_erased_guard` trigger now refuses it.

### Measured, not asserted (B53, SIMULATED)
Three synthetic waves of 6 orders each:
- guaranteed courier pay: 2302–2354 cents per route-hour (target ≥ 2000, excluding tips);
- 3.56 deliveries per route-hour (target ≥ 3);
- empty-mile share: NOT_MEASURED.

These figures use estimated minutes and approximate distances. Evidence: `docs/execution/evidence/rehearsal-multi-wave.json`.

## B56–B70 (branch `claude/relaygrid-b56-b70`, 2026-12-16)

| Suite | Command | Result |
|---|---|---|
| SQL | `scripts/db-test.sh` | 865 assertions, 0 failing files |
| Unit | `npx vitest run tests/unit` | 172 passed, 6 skipped (OSRM live: needs `OSRM_URL`) |
| Integration | `scripts/with-db.sh npx vitest run --config vitest.integration.config.ts` | 140 passed, 19 files, one database per file |
| E2E (Chromium) | `npm run build && npm run test:e2e` | 36 passed, including `workspace-controls` (7 journeys) |
| Migrations / upgrade | `scripts/check-migrations.sh`, `scripts/upgrade-test.sh` | 46 files ok; 16 baseline + 30 new |
| Seven-day rehearsal | `scripts/rehearsal/run.sh` | 9 runs, 69/69 checks each, 0 errors |

Scope: local. CI runs the same suites, plus Firefox and WebKit for the persona spec. No hosted evidence exists.
