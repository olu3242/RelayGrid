# Test evidence

Each entry: command, environment, result, commit. Results are pasted from actual runs, never inferred.

## Database (`scripts/db-test.sh`)
Environment: ephemeral PostgreSQL 16.15 cluster, Supabase shim (`tests/db/00_supabase_shim.sql`), migrations applied in order to an empty database, one cloned database per test file.

| Date | Commit | Files | Assertions | Result |
|---|---|---|---|---|
| 2026-12-14 | d4206b6 | 10_rls_foundation | 29 | PASS |
| 2026-12-14 | (B02 closure) | 10_rls_foundation, 20_b02_closure | 61 | PASS |

Negative control (2026-12-14): a deliberately broken assertion exits non-zero.
Concurrency: two dblink sessions race to remove different owners; READ COMMITTED → second rejected after first commits; REPEATABLE READ → second fails with `could not serialize access`.
