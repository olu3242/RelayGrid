# Decision register

| ID | Date | Decision | Source | Status |
|---|---|---|---|---|
| D-001 | 2026-12-11 | Supabase project `npyzastyanbwxptoutek`; San Antonio pilot; brand Carbon/Signal/Cloud; Space Grotesk/Inter | README baseline | Accepted |
| D-002 | 2026-12-11 | 70/18/12 split is a versioned simulation hypothesis only, never binding | README baseline | Accepted |
| D-003 | 2026-12-11 | Independent territory sales NO-GO pending legal/commercial review | README baseline | Accepted |
| D-004 | 2026-12-14 | Deleting a user who is an org's last owner is blocked until ownership is transferred | Founder review of PR #1 | Accepted |
| D-005 | 2026-12-14 | HQ cross-org access = directory read (orgs, territories) + time-boxed (≤8h), reasoned, audited, read-only per-org grants | Founder review | Accepted, implemented B02 |
| D-006 | 2026-12-14 | Customers/anon see service availability and postal-code coverage only (`check_service_availability`, `list_service_coverage`) | Founder review | Accepted, implemented B02 |
| D-007 | 2026-12-14 | `supabase/migrations/` (14-digit timestamp prefix) is the canonical migration source; `database/` retired | Founder review | Accepted |
| D-008 | 2026-12-14 | Hosted apply deferred until access restored and remote schema reconciled against `supabase/migrations` | Founder review | Accepted |
| D-009 | 2026-12-14 | CI on GitHub Actions; DB tests run against disposable PostgreSQL 16 with a Supabase auth/privilege shim | Founder review | Accepted |
| D-010 | 2026-12-14 | Membership org/user keys immutable; moves are remove + re-invite (each audited in its own org) | Founder review gap #2 | Accepted |
| D-011 | 2026-12-14 | Ownership invariant enforced by a deferrable constraint trigger that writes the org row (serializes per org in all isolation levels) | Founder review gap #1 | Accepted |
| D-012 | 2026-12-14 | B03 stays "brand system + prelaunch landing"; identity/onboarding lands in B04 per B04–B20 mandate | Mandate §01 | Accepted |
| D-013 | 2026-12-14 | Extensions live in schema `extensions` (Supabase layout); local shim mirrors hosted default privileges | Engineering | Accepted |
| D-014 | 2026-12-15 | Platform ops (owner/admin/dispatcher/finance) read merchant orders only once submitted for fulfilment (not draft/quoted); couriers never read orders via org membership, only via assignment | Engineering (corporate-operated pilot) | Accepted |
