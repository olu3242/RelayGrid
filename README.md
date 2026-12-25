# RelayGrid

AI-native, territory-aware local delivery infrastructure. **Status: staging development only.**

## Product scope
- San Antonio corporate-operated pilot
- B2B merchant and B2C customer delivery
- Courier and fleet capacity
- VeloCity territory operator architecture (commercial launch deferred)
- Constraint-aware routing, custody evidence, recovery, and reconciled settlement
- Persona-aware interfaces with one shared design system

## Non-negotiable safeguards
- No live dispatch, payment capture, payout or territory sales until independently certified.
- No tenant access without verified organization membership and explicit role.
- No service-role secrets in browser code.
- No AI bypass of hard logistics, authorization or financial constraints.
- No claims of completed tests or deployment without evidence.

## Delivery plan
1. **B01** Repository, architecture, decisions, and traceability.
2. **B02** Database schema, RLS, identity, memberships, territories.
3. **B03** Brand system and prelaunch landing page.
4. **B04** Persona workspaces and authorized navigation.
5. **B05-B08** Orders, constraints, capacity, route optimization.
6. **B09-B12** Dispatch, evidence, recovery, settlement, agents.
7. **B13-B14** Simulation, performance, security, E2E and staging release.

## Initial decisions
- Supabase project: `npyzastyanbwxptoutek`
- Pilot: San Antonio, Texas
- Primary brand: Carbon `#101010`, Signal `#B8F53C`, Cloud `#F5F5F0`
- Typography: Space Grotesk / Inter
- Financial 70/18/12 split: simulation hypothesis only, versioned and configurable
- Independent territory sales: NO-GO pending legal and commercial review

## Acceptance evidence
Each batch records requirement IDs, migration IDs, test results, commit SHA, deployment URL (if any), blockers, and GO/NO-GO.

## Security baseline
All exposed database tables require RLS. Tenant-owned rows must use membership-based authorization, never user-editable metadata. Privileged backend actions must be authenticated and audited. Financial journal writes must be atomic, balanced and idempotent.

## Database
- Canonical migrations: `supabase/migrations/<14-digit timestamp>_<name>.sql` (D-007). `database/` is retired.
  - `20261211000000_foundation` — orgs, memberships, territories, orders, RLS.
  - `20261214000000_foundation_hardening` — RLS helpers, profiles, append-only audit log, FK indexes.
  - `20261214010000_b02_closure` — concurrency-safe owner invariant, immutable membership keys, scoped audited HQ access, customer coverage functions, grant hygiene.
- Clients are read-only and membership-scoped; writes go through the service role or audited RPCs.
- Verification: `scripts/db-test.sh` (empty PostgreSQL 16 → all migrations → per-file isolated tests; Supabase auth/default-privilege shim is test-only). CI: `.github/workflows/ci.yml`.

## Application (B04–B20)
Next.js App Router persona workspaces over the database RPCs. The server runs each request as `anon`, `authenticated` or `service_role` with JWT claims set, so RLS and RPC guards apply exactly as for any client.
- Workspaces: `/app/hq` (founder command center), `/app/ops`, `/app/merchant`, `/app/courier`, `/app/fleet`, `/app/customer`, `/app/finance`, `/app/simulator`, `/app/agents`, `/app/crm`, `/app/network`, `/app/readiness`; public `/` and `/track/[token]`.
- Domain engines (TS, unit-tested): `src/domains/{pricing,routing,dispatch,simulation,agents,network,recovery}`.
- Outbox worker: `npm run worker`.
- Environment: `.env.example`. Local sign-in works with synthetic accounts only and is refused outside local/CI.

```bash
npm ci
scripts/db-test.sh                                    # SQL suites
npx vitest run                                        # unit
npm run test:integration                              # golden scenarios on an ephemeral seeded DB
npm run build && npm run test:e2e                     # Playwright pilot day
scripts/with-db.sh npx next start -p 3000             # local demo (synthetic data)
```

## Documentation
- `docs/ROLE-PERMISSION-MATRIX.md`, `docs/BUSINESS-RULES.md`, `docs/RUNBOOKS.md` (deployment, backup, incident, SOPs, UAT), `docs/KNOWN-LIMITATIONS.md` (release notes), `docs/screenshots/` (verified captures).

## Execution records
`docs/execution/`:
- `B04-B20-MASTER-PLAN.md`
- `IMPLEMENTATION-REGISTER.md`
- `GOLDEN-SCENARIOS.md`
- `PILOT-READINESS.md` (R01–R30, economics, GO/NO-GO)
- `DECISION-REGISTER.md`
- `BLOCKERS.md`
- `TEST-EVIDENCE.md`
- `RESUME.md`

## Next
Founder decisions (D-020 return billing, R16 price validation). Hosted staging after BLK-001 is cleared and the remote schema is reconciled.
