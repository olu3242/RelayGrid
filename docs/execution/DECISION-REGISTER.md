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
| D-015 | 2026-12-16 | Internal agent roster codes ATLAS, PULSE, RELAY, GUARDIAN, CLARA, FINN, SAGE, NEXUS are working names only; agents propose, deterministic RPCs execute; forbidden for every agent: pricing-policy change, ledger transfer, payout, agent-policy change, live dispatch | Engineering (B15) | Proposed — founder may rename |
| D-016 | 2026-12-16 | Retire `pilot-*-v1`, activate `pilot-pricing-v2` / `pilot-courier-comp-v2`. Evidence: B13 sim (seed 42, 45/day) showed v1 negative contribution on every standalone order (5 mi: $14.24 price vs $18.05 pay) and −$2,737/mo operating profit. v2: list $9.99 + $1.75/loaded mi (5 mi = $18.74), formula $3.00 + $0.70/mi + $0.20/min + $1.00/extra stop; courier floors unchanged. Sim: courier est. net ≈ $21.96/h, break-even ≈ 12 deliveries/day. Still a hypothesis — validate with merchant price tests before any real transaction | B13 simulation evidence | Accepted (pilot hypothesis) |
| D-017 | 2026-12-17 | Anonymous surface is an explicit allowlist asserted in CI: service coverage, merchant-interest capture (consent required, no email enumeration, global rate cap), token tracking (hashed, ≤14-day, revocable, no address/recipient/courier PII) and token feedback (post-delivery, once) | Engineering (B03/B16/B17) | Accepted |
| D-018 | 2026-12-17 | Notifications are capture-only: the schema has no `sent` status, capture refuses to run unless `notifications_mode='capture'`, marketing exists only as `draft`. Readiness PASS requires ≥20 chars of evidence plus a named verifier (DB constraint) | Mandate (NO-GO external comms; no auto-PASS) | Accepted |
| D-019 | 2026-12-17 | A failed attempt at the door requires a hashed failed-attempt photo; closing a return requires a return hand-off record; a route stays in progress while a failed package is still in the vehicle | Mandate G10/G11 (custody evidence) | Accepted |
| D-020 | 2026-12-17 | Returned orders: courier route pay accrues in full for the attempt + return (fair compensation). Merchant billing for failed/returned deliveries (charge, partial charge or none) is **not decided**; no merchant revenue is posted for returns until the founder decides | Engineering; commercial terms are founder-owned | Open — founder decision required |
| D-021 | 2026-12-17 | Route completion releases the courier's capacity reservation at completion time; a reservation that had not started is removed | Defect found by G03/G10 integration tests | Accepted |
| D-022 | 2026-12-17 | Local sign-in resolves synthetic accounts with one read-only lookup as the connection owner, refused unless AUTH_MODE=local and APP_ENV is local/ci; all other UI data access runs under anon/authenticated/service_role | Engineering (BLK-001 workaround) | Accepted (local only) |
