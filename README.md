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
- Migrations: `database/NNN_*.sql`, applied in order. `001` foundation, `002` hardening (RLS helpers, profiles, append-only audit log, last-owner guard, FK indexes).
- Clients are read-only and membership-scoped; writes go through the service role or audited RPCs.
- Local verification: `scripts/db-test.sh` (ephemeral PostgreSQL 16 + Supabase auth shim; the shim is test-only).

## Next
B02 remaining: platform/HQ cross-tenant read model, territory visibility for customers, hosted apply after review. Then B03 landing page and B04 persona workspaces.
