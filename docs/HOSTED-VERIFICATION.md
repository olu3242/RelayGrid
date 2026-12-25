# Hosted verification (B59)

**Hosted status: BLOCKED (BLK-001).** On 2026-12-15 a read-only Supabase MCP call (`list_tables`, project `npyzastyanbwxptoutek`) was retried and returned "You do not have permission to perform this action". No hosted object was read or changed, and no hosted migration was applied.

All the evidence below is local or CI evidence of the **adapter**. None of it says anything about the hosted project. A row reaches HOSTED only once the hosted run in §3 has been executed against the real project, with its evidence committed.

## 1. Identity certification matrix

Evidence classes:
- UNIT: vitest, no network.
- INT: an integration test against a disposable Postgres plus an in-process GoTrue double that speaks the provider's HTTP contract.
- SQL: pgTAP-style assertions in `tests/db`.
- E2E: Playwright against the local build.

| # | Capability | Local adapter evidence | Class | Hosted |
|---|---|---|---|---|
| 1 | Identity creation (sign-up, confirm redirect back to `AUTH_SITE_URL`) | `supabase-auth.ts` signUp; `supabase-auth.test.ts` "MFA verify … sends links back to this site" | UNIT | BLOCKED |
| 2 | Invitation (single-use link, provider-held session, then password) | `wave-d-identity` "invitation link holds a session only through the provider"; `30_b04_identity.sql` invitations | INT, SQL | BLOCKED |
| 3 | Email verification (`email_not_confirmed` refused with a stable message) | `supabase-auth.test.ts` "maps provider errors … without account enumeration" | UNIT | BLOCKED |
| 4 | Recovery (`verifyOtp(type=recovery)`, redirect to this site only) | `supabase-auth.test.ts` recovery redirect; adapter `verifyOtp` | UNIT | BLOCKED |
| 5 | MFA enrolment (TOTP `/factors`) | `startMfaEnrollment` → `enrollTotp`; `/auth/mfa` page | UNIT (contract), E2E (page renders) | BLOCKED |
| 6 | MFA challenge and verification, aal1 → aal2 | `wave-d-identity` "aal1 ops session is refused privileged commands; after TOTP … aal2"; `20_b02_closure.sql` | INT, SQL | BLOCKED |
| 7 | Session refresh (rotation) | `wave-d-identity` "rotates on refresh" | INT | BLOCKED |
| 8 | Session expiry (expired, tampered, wrong audience or `alg=none` tokens refused; HS256 and ES256/JWKS) | `supabase-auth.test.ts` tokens | UNIT | BLOCKED |
| 9 | Session revocation on sign-out | `wave-d-identity` "revokes on sign-out" | INT | BLOCKED |
| 10 | Membership and last-owner protection | `10_rls_foundation.sql`, `30_b04_identity.sql` | SQL | BLOCKED |
| 11 | Roles and RLS isolation | `10_rls_foundation.sql`, `route-guard-coverage.test.ts`, `ROLE-PERMISSION-MATRIX.md` | SQL, UNIT | BLOCKED |
| 12 | Suspension: no session on sign-in or refresh, whatever the provider says | `wave-d-identity` "a suspended account never receives a session" | INT | BLOCKED |
| 13 | Organization switching, only to a held workspace and recorded as `org_switched` | `switchOrganization` in `src/app/actions.ts`; `30_b04_identity.sql` `my_workspaces` | SQL | BLOCKED |
| 14 | Privileged actions need aal2; HQ cross-org grants are scoped, read-only, expiring and audited | `wave-d-identity` aal gate; `20_b02_closure.sql` HQ grants | INT, SQL | BLOCKED |

## 2. Fail-closed and configuration errors (locally verified)

- With `AUTH_MODE=supabase` and configuration missing, the app refuses to start and names each missing variable. There is no local fallback (`env-auth-mode.test.ts`).
- `APP_ENV` and `AUTH_MODE` are required and have no default, so a host that omits either refuses to start instead of enabling synthetic sign-in (`env-auth-mode.test.ts`).
- `AUTH_MODE=local` also refuses any database that is not on the same machine (localhost or a unix socket), whatever `APP_ENV` says (`env-auth-mode.test.ts`).
- A remote database must use verified TLS (`DATABASE_CA_CERT`, or `sslmode=verify-full`); plaintext, `require` and `no-verify` are refused (`db-config.test.ts`).
- Outside local/CI, evidence must use the private bucket. An unset or `local` `EVIDENCE_BACKEND` refuses to start (`env-auth-mode.test.ts`).
- The worker exits on a configuration error instead of retrying forever (`hosted-bootstrap.test.ts`).
- Synthetic sign-in is refused in staging. Production is NO-GO in code (`env-auth-mode.test.ts`).
- Configuration is rejected in these cases (`supabase-auth.test.ts`):
  - plain `http`;
  - short secrets;
  - malformed JWKS;
  - the wrong `SUPABASE_EXPECTED_REF`.
- An unreachable provider is reported as unavailable, never as success.
- Only the anon key is used for sign-in. The service-role key is server-only and never reaches browser bundles (`csp.test.ts`, the build check).
- Synthetic identities (`*@relaygrid.local` fixtures) exist only in local and CI databases. No script writes them to a hosted project, and the verifier below cannot write at all.

## 3. Hosted run, prepared and not executed

`scripts/hosted/verify-readonly.ts`:
- Every inspection runs inside `begin transaction read only`, with `default_transaction_read_only=on`. It is always rolled back, and only `SELECT` statements are allowed.
- It refuses a local database unless `--self-test` is passed. A self-test writes no hosted evidence and is labelled `LOCAL_SELF_TEST_NOT_HOSTED_EVIDENCE`.
- It compares `supabase_migrations.schema_migrations` and the public tables with `supabase/migrations/`, and lists tables without RLS.
- It reports required configuration by **name** only. Values are never printed.
- With no `HOSTED_DATABASE_URL` it writes `status: BLOCKED` to `docs/execution/evidence/hosted-drift.json` and exits with code 3. That file is the current committed state.

Executed checks:

| Check | Result |
|---|---|
| No URL | BLOCKED, exit 3 |
| Local URL without `--self-test` | refused, exit 2 |
| Local self-test | ran read-only and reported a missing migration history, i.e. drift. This was the intended result: a local DB has no `supabase_migrations` schema |

Once BLK-001 clears, the founder:
1. provides a **read-only** role URL;
2. runs `HOSTED_DATABASE_URL=… npx tsx scripts/hosted/verify-readonly.ts`;
3. reviews the drift report.

The URL needs verified TLS too: set `DATABASE_CA_CERT` alongside it.

After that, any hosted apply follows RUNBOOKS §1 with explicit approval, including the one-time bootstrap (§1 step 6). Then rows 1–14 are repeated with a disposable hosted test identity, created by the founder, and the evidence is recorded in this file.

## 4. B81 hosted readiness (2026-12-16)

**Hosted status: still BLOCKED (BLK-001).** Two read-only Supabase MCP calls were retried for project `npyzastyanbwxptoutek`, `get_project` and `list_migrations`. Both returned "You do not have permission to perform this action". Nothing hosted was read or changed.

### 4.1 Adapter readiness

These are tracked independently. `scripts/hosted/provider-readiness.ts` builds the report from configuration names only (never values) and writes `docs/execution/evidence/provider-readiness.json`.

| Adapter | Local status (this environment) | Hosted mode when configured | Blocker |
|---|---|---|---|
| Supabase Auth | LOCAL_ONLY (synthetic sign-in, refused outside local/CI) | CONFIGURED_UNVERIFIED or MISSING_CONFIG | BLK-001 |
| Evidence storage | LOCAL_ONLY (filesystem) | CONFIGURED_UNVERIFIED (private bucket) | BLK-001 |
| Routing | LOCAL_ONLY (APPROXIMATE) | CONFIGURED_UNVERIFIED (OSRM) | BLK-007 |
| Payments | SIMULATED | (no real adapter) | BLK-003 |
| Payouts | SIMULATED | (no real adapter) | BLK-003 |
| Screening | SIMULATED | (no real adapter) | BLK-004 |
| Email | CAPTURE_ONLY | NO-GO | external communications |
| SMS | CAPTURE_ONLY | NO-GO | external communications, 10DLC |
| AI | DISABLED (deterministic) | CONFIGURED_UNVERIFIED (needs DB switch + budget) | approved spend |
| Accounting | NOT_INTEGRATED (journal export only) | NOT_INTEGRATED | founder choice |
| Request attribution (L19) | LOCAL_ONLY (`first`) | CONFIGURED_UNVERIFIED (`vercel` / `hops:N` / `none`) | none |

No row can report a hosted pass. "Configured" means the adapter would start. It does not mean it works against the provider (`hosted-readiness-b81.test.ts` asserts this).

### 4.2 Consolidated configuration

- `.env.example` lists every variable by name.
- `src/server/env.ts` refuses to start in these cases:
  - local sign-in outside local/CI;
  - production;
  - incomplete hosted identity configuration;
  - since B81: a missing or spoofable `TRUSTED_PROXY`, or a missing `RATE_LIMIT_SALT`, outside local/CI.
- `verify-readonly.ts` now also requires `TRUSTED_PROXY` and `RATE_LIMIT_SALT`.

### 4.3 Migration drift

`scripts/hosted/verify-readonly.ts` was re-run. It wrote `BLOCKED` to `hosted-drift.json` and exited with code 3, because there is no read-only connection. Locally, `scripts/check-migrations.sh` and `scripts/upgrade-test.sh` pass with the B81 migration.

### 4.4 Erasure (L20)

These are local results, from `99_b81_erasure.sql` and `wave-h-erasure.test.ts`, with evidence in `erasure-lifecycle.json`:
- the planning and hold matrix;
- local identity scrub;
- byte deletion with rollback on a failed delete;
- dead letter, then intervention, then audited retry.

The hosted parts are covered only by a recorded-contract unit test, which checks the soft-delete call and that no error body is echoed: provider soft delete (`DELETE /auth/v1/admin/users/{id}` with `should_soft_delete`) and private-bucket deletion. Status: NOT_TESTED hosted.
