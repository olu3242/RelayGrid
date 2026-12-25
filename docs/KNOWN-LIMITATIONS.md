# Known limitations and release notes

## Release notes — B04–B20 (PR #2, local/CI scope)
**Database:** 16 migrations covering:
- identity and workspaces;
- order engine;
- versioned pricing (v2 active);
- capacity, routing, dispatch, custody, exceptions;
- ledger;
- simulation storage, governed agents, CRM capture, tracking and feedback, capture-only notifications, founder command center, readiness register;
- dispatch candidate feed;
- failed-attempt and return evidence.

**App:** Next.js persona workspaces:
- HQ, ops, merchant, courier, fleet, customer, finance;
- simulator, agents, CRM, network, readiness;
- the landing page and anonymous tracking.

**Tests:** 283 SQL assertions, 74 unit, 29 integration and 4 E2E, all passing. CI runs both a database job and an app job.

## Limitations
| # | Limitation | Impact | Path forward |
|---|---|---|---|
| L1 | Local session adapter only; no hosted Supabase Auth adapter or MFA enrolment UI | Cannot run hosted | BLK-001 |
| L2 | Distances are haversine × 1.3 detour (labelled `approximate`); no road-network provider | Mileage/ETA estimates; floors use conservative assumptions | Integrate provider with fallback (G19) |
| L3 | Evidence files stored on local disk (`EVIDENCE_DIR`) | Not durable; single host | Private object storage bucket |
| L4 | Payments, payouts and background checks are simulated | No real money or screening | BLK-003/004 |
| L5 | Notifications captured only, never delivered | Recipients get no SMS/email | Provider + consent review (NO-GO now) |
| L6 | Agents use deterministic simulated brains | No model reasoning | R29 evaluation |
| L7 | No offline-first courier client; the server contract (idempotent client event ids, 72 h window) exists | Couriers need connectivity in the web workspace | PWA |
| L8 | Merchant billing for returns undecided | Returns earn no revenue | D-020 |
| L9 | Accessibility, mobile and performance not audited | Unknown | Audits (R-items NOT_TESTED) |
| L10 | Re-planning a failed order (`failed → planned`) keeps the original route link | That route cannot complete automatically until the order leaves it | Detach route on re-plan (next batch) |
| L11 | Simulator overhead default ($1,200/mo) differs from the seeded fixed costs ($560/mo); command center uses recorded fixed costs | Simulation more conservative than seed | Founder to confirm actual fixed costs |
| L12 | Default scenario misses KPI targets for deliveries/hour (<3), deadhead (27% > 20%) and positive routes (99%) | Economics need denser scheduled routes | Merchant mix + scheduled batching |
