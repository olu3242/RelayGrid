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
