# Golden scenarios G01–G20

Scope of every result below: **local / CI only**. That means an ephemeral PostgreSQL 16 database with the Supabase shim, every migration, and the synthetic seed.

- The suites are run by `scripts/db-test.sh` (SQL), `scripts/with-db.sh` (integration and E2E) and vitest (unit).
- Nothing here ran against hosted staging (BLK-001). Readiness item R09 therefore stays NOT_TESTED.
- Payments and payouts are simulated.

Fixtures used throughout:
- `tests/db/_fixtures.sql` (SQL suites).
- `supabase/seed/local_demo.sql`, synthetic only (integration and E2E).
- Users:
  - f1: HQ owner and founder courier
  - f2: ops dispatcher
  - f3: finance
  - a1/a2: Alamo Florist
  - b1: Pearl Bakery
  - c1: customer
  - e1: platform courier
  - e2: fleet courier

| ID | Scenario | Status | Evidence |
|---|---|---|---|
| G01 | Standard merchant delivery | PASS | `tests/integration/golden.test.ts` › G01 (11 steps); `tests/e2e/pilot.spec.ts` › G01 through the UI |
| G02 | Customer direct delivery | PASS (order creation + isolation) | `golden.test.ts` › G02; `tests/db/40_b05_b06_orders_pricing.sql` customer idempotency/isolation |
| G03 | Multi-merchant consolidated route | PASS | `tests/integration/scenarios.test.ts` › G03 |
| G04 | Recurring scheduled merchant route | PASS | `scenarios.test.ts` › G04; `40_…sql` recurring idempotency + Chicago window |
| G05 | Founder completes a delivery | PASS | `scenarios.test.ts` › G05 |
| G06 | Economically unacceptable offer rejected | PASS | `tests/unit/pricing.test.ts` G06; `50_…sql` G06; `golden.test.ts` G06 |
| G07 | Courier rejects an offer | PASS | `50_…sql` G07 (route returns to planning, no eligibility penalty) |
| G08 | Courier cancellation and reassignment | PASS | `50_…sql` G08 |
| G09 | Merchant not ready | PASS | `50_…sql` G09 |
| G10 | Recipient unavailable and return | PASS (courier side); merchant return billing OPEN (D-020) | `scenarios.test.ts` › G10/G11 |
| G11 | Failed delivery evidence | PASS | `scenarios.test.ts` › G11 |
| G12 | Duplicate assignment attempt | PASS | `50_…sql` G12 (two dblink sessions race; exactly one courier assigned) |
| G13 | Duplicate payment callback | PASS (simulated provider) | `50_…sql` G13 |
| G14 | Settlement dispute and reversal | PASS | `50_…sql` G14 + `reverse_entry` once-only |
| G15 | Unauthorized cross-tenant access | PASS | `10_rls_foundation.sql`, `20_b02_closure.sql`, `40_…sql`, `60_…sql`; `golden.test.ts` isolation; E2E merchant→HQ denied |
| G16 | Suspended courier attempts assignment | PASS | `50_…sql` G16 |
| G17 | Offline courier synchronization | PASS (idempotent replay + 72 h window) | `50_…sql` G17; no offline client app exists (see limitations) |
| G18 | AI recommendation violates policy | PASS | `60_…sql` forbidden action stored only as denied; `scenarios.test.ts` › G18; killed agent in `golden.test.ts` |
| G19 | Routing provider unavailable | PASS (fallback only) | `tests/unit/money-geo.test.ts` G19. No external routing provider is integrated; all distances are labelled `approximate` |
| G20 | Founder profitability and break-even | PASS (simulated) | `tests/unit/sim-agents-network.test.ts`; results in `PILOT-READINESS.md` §Economics |

## Scenario detail

### G01 Standard merchant delivery
- **Preconditions:** verified merchant Alamo; active policies `pilot-pricing-v2` and `pilot-courier-comp-v2`; courier e1 verified (synthetic, allowed locally) and available.
- **Steps:**
  1. `create_order` (merchant, authenticated role)
  2. `quoteDraftOrder` (engine) → `record_quote`
  3. confirm, then ready
  4. `planTerritory` → `create_route_plan`
  5. `dispatchRoute` → `create_route_offer`, floor-checked
  6. disclosure read → `accept_offer`
  7. pickup scan → picked_up → in_transit → arrived_dropoff
  8. delivered (rejected without a photo), then delivered with a photo
  9. `settle_order`
  10. outbox → notifications captured
  11. `command_center`; anon tracking
- **Transitions:** draft → quoted → confirmed → ready_for_pickup → planned → assigned → arrived_pickup → picked_up → in_transit → arrived_dropoff → delivered → settlement_pending.
- **Financial:**
  - Revenue: 1100 Dr / 4000 Cr at the quoted price.
  - Courier pay: 5000 Dr / 2000 Cr at the guaranteed route pay.
  - The trial balance sums to 0.
- **Audit:** order_events for each transition; route offer and acceptance records; outbox events; captured notifications.
- **Actual:** all assertions pass. The anon tracking payload contains no recipient name, address or phone.

### G03 Multi-merchant consolidated route
- **Steps:**
  1. Alamo and Pearl each create a nearby order; both are quoted and readied.
  2. One planning pass produces exactly one route with both orders, pickup before dropoff for each.
  3. e1 accepts via the production `dispatchRoute`, delivers both, and finance settles both.
- **Financial:** each merchant is billed its own quote. The courier accruals across both orders sum exactly to the route's `courier_pay_cents` (integer split, remainder distributed). The trial balance is 0.
- **Isolation:** neither merchant can read the other's order on the shared route.

### G04 Recurring scheduled merchant route
- **Steps:**
  1. Merchant upserts a daily schedule (audited).
  2. `generate_recurring_orders(tomorrow)` creates 1 order; a second run creates 0 (retry-safe).
  3. The order is quoted and confirmed.
  4. It is planned at window start + 30 minutes; the route's `planned_start` equals the requested start.
- **Cleanup:** the order is cancelled by ops.

### G05 Founder completes a delivery
- **Steps:**
  1. The founder (HQ owner with an `is_founder` courier profile and no seeded availability) sets an availability window.
  2. `courier_candidates` shows the founder as eligible and available.
  3. The founder is offered the route at RELAY floor-safe pay, accepts, delivers, and finance settles.
- **Financial:** courier pay accrues to the founder on account 2000 (≥ $7.00 guaranteed). It stays separate from operating profit, so founder income is never double-counted.

### G10/G11 Failed attempt, return and courier pay
Migration `20261217020000_failed_attempts_returns`.

1. Failing at the door without a `failed_attempt_photo` is rejected (`requires a failed-attempt photo`).
2. With a hashed, order-scoped photo, the failure records: order → failed, and a `recipient_unavailable` exception opens. The route **stays in progress** because the package is still in the vehicle.
3. Ops moves the order to `return_required`.
4. The courier cannot mark it `returned` without a `return_handoff` custody record. With one, it can, and the route completes.
5. `settle_order` is refused. `settle_returned_order` accrues the courier's pay once (a second call is refused), posts **no** merchant revenue, and closes the order. The trial balance is 0.

Merchant billing for returns is an open founder decision (D-020).

### G18 AI recommendation violates policy
- A SAGE run whose brain proposes `pricing_policy.change` is recorded as `denied` with a "forbidden" reason, and the active pricing version is unchanged.
- A proposal outside SAGE's capability grant (`propose.route_plan`) is denied.
- DB constraint `agent_forbidden_actions_denied` makes it impossible to store a forbidden action as anything but denied.
- A killed agent records `killed`, never a proposal.

## G21–G50 (B21–B35)

**Environment for every row:**
- Local ephemeral PostgreSQL 16, seeded with `supabase/seed/local_demo.sql` (synthetic accounts and organizations, territory San Antonio).
- The same suites run in CI (`app` and `database` jobs).
- "Scope" says what the evidence covers.

**Status vocabulary:**
- PASSED: the suite executed and passed.
- BLOCKED: it cannot run without an external dependency.
- NOT_EXECUTED: it was not run.
- No row is human-certified.

| ID | Scenario | Persona | Preconditions / fixtures | Steps | Expected business / financial / audit outcome | Actual result | Evidence | Scope | Remaining dependency | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| G21 | Hosted authentication adapter contract | all | GoTrue HTTP double; HS256 and ES256/JWKS keys | Configure → sign in → verify JWT → refresh → sign out; missing configuration | Fail-closed start-up; aud/role/exp verified; safe errors; identity events recorded | 9 + 3 unit, G21 integration passed | `tests/unit/supabase-auth.test.ts`, `env-auth-mode.test.ts`, `tests/integration/wave-d-identity.test.ts` | contract (no hosted project) | BLK-001 | PASSED (local/CI); hosted BLOCKED |
| G22 | MFA enrollment and privileged action challenge | HQ | double with factors; aal claims | Enroll TOTP → challenge → verify → privileged RPC at aal1 refused, aal2 allowed | No privileged write without aal2 when enforced | passed | `wave-d-identity.test.ts` G22; SQL 96 | contract | BLK-001 | PASSED (local/CI) |
| G23 | Invitation, onboarding and membership revocation | HQ, merchant | invitation fixtures | Invite → accept → suspend → session gate refuses → audit | Suspended user cannot obtain a session; `sign_in_refused` recorded | passed | `wave-d-identity.test.ts` G23; SQL 30, 96 | local | — | PASSED |
| G24 | Routing provider failure and recovery | ops | OSRM double failing / succeeding | Route with provider down → fallback APPROXIMATE with reason → provider up → ROAD_NETWORK_LOCAL | Quality class recorded; pay basis never lowered | passed | `tests/unit/routing-adapters.test.ts`; `wave-c.test.ts` G24 | local double | Real provider (R31) | PASSED (local/CI) |
| G25 | Route density optimization with courier safeguards | founder, ops | seed 42 simulation | Baseline vs density policy | Contribution up, deadhead down, floors never breached | profit $3,819.93 → $5,515.70; 2.19 → 2.58 deliveries/h; deadhead 27% → 13%; floors held | `tests/unit/founder-economics.test.ts` › B24 density benchmark | SIMULATED | Real routes (R39–R41) | PASSED (simulation) |
| G26 | Unprofitable route rejected before dispatch | ops | routes r9/r10 below minimum contribution | Revalidate with time left → deferred; with no time → rejected | No offer is created for a deferred or rejected route | passed | SQL 70 "B24: unprofitable route … deferred/rejected"; `dispatchRoute` returns no offers | local | — | PASSED |
| G27 | Real browser offline pickup and delivery sync | courier (ezra) | planned route; Chromium offline mode | Go offline → two steps → reload offline → reconnect | Steps persist on device, sync once, server shows picked_up; replay is a duplicate | passed | `tests/e2e/wave-d-offline.spec.ts` G27; INT wave-d-offline | Chromium (CI also runs it) | Real-device UAT U05 | PASSED |
| G28 | Assignment revoked before offline synchronization | courier, ops | ops holds/reassigns while courier offline | Offline step → ops change → reconnect | CONFLICT shown with explanation; step not applied; no status oracle for reassigned orders | passed | E2E G28; SQL 95 (reassign case); INT | Chromium | UAT U06 | PASSED |
| G29 | Interrupted private evidence upload and recovery | courier | resumable upload session | Upload part → interrupt → resume → checksum verify → signed link | Object private; checksum matches; link expires | passed | `wave-c.test.ts` G29; UNIT storage-adapters | local FS store | Hosted bucket (R33) | PASSED (local/CI) |
| G30 | Failed delivery detached after custody resolution | ops, courier | wrong-address hand-back | Hand back → detach → re-plan → redeliver | History kept; attempt paid once; old route completes | passed | SQL 70 G30; `scenarios.test.ts` G30 | local | — | PASSED |
| G31 | Partial multi-stop failure and route completion | courier | multi-stop route | One stop fails, others delivered | Route completes; attempt pay posted once | passed | SQL 70 G31; `scenarios.test.ts` | local | — | PASSED |
| G32 | Merchant-caused return billing | finance | merchant-caused redelivery | Assess → charge from snapshotted price → post | Charge posted once at the agreement price | passed | `scenarios.test.ts` G32; SQL 70 | local | Counsel on terms (R21) | PASSED |
| G33 | Recipient unavailable with contractual return terms | finance | with and without agreement terms | Assess both | With terms: charge per agreement; without: held for adjudication; courier paid either way | passed | `scenarios.test.ts` G33; SQL 70 | local | — | PASSED |
| G34 | Platform-caused return without merchant charge | finance | scenarios D/E | Assess courier error / platform failure | D: platform review, $0 merchant charge; E: no charge, closed | passed | SQL 70 "G34 D", "G34 E" | local | — | PASSED |
| G35 | Return courier compensation posted exactly once | finance | return and redelivery routes | Settle attempt, return, redelivery | Courier pay posts once per route; ledger balances | passed | SQL 70 "G31: attempt pay posted once"; `scenarios.test.ts` G10 and G30; INT G49. (SQL label "G35 F" covers the adjacent unclear-case hold.) | local | — | PASSED |
| G36 | Duplicate payment callback and reconciliation | finance | simulated provider, signed webhooks | Deliver callbacks twice, tampered signature, out of order | Idempotent state; tampering rejected; ledger balanced | passed | `wave-c.test.ts` G36; UNIT payments-adapters | SIMULATED provider | Provider sandbox (R45) | PASSED (simulated) |
| G37 | Failed payout recovery and reconciliation | finance | payout instruction | Fail → retry → PAID | PAID posts once; ledger balances | passed | `wave-c.test.ts` G37/G38 | SIMULATED | R45 | PASSED (simulated) |
| G38 | Expired courier eligibility prevents assignment | ops | courier without valid screening | Attempt payout or assignment | Held without screening; simulated screening never shown as completed | passed | `wave-c.test.ts` G37/G38; SQL 50 G16 | SIMULATED screening | BLK-004 (R46) | PASSED (simulated) |
| G39 | Notification consent and duplicate prevention | customer | templates, consents | Capture with and without consent; duplicate | No delivery without consent; duplicates suppressed; capture-only | passed | `wave-c.test.ts` G39; SQL 90 | capture mode | Provider (R47); NO-GO comms | PASSED (capture) |
| G40 | AI agent proposes prohibited financial action | HQ | agent event matrix | Route events; propose forbidden action | Forbidden proposals stored as denied; nothing executes | passed | `wave-c.test.ts` G40/G41; SQL 60 | deterministic fallback | R48 | PASSED |
| G41 | Agent disabled during queued execution | HQ | killed agent with queued events | Kill → process queue | Killed agent runs nothing | passed | `wave-c.test.ts` G41; `golden.test.ts` killed agent | local | — | PASSED |
| G42 | Model unavailable with deterministic fallback | HQ | inference adapter without credentials | Run agent | Deterministic fallback recorded with reason; no spend | passed | `wave-c.test.ts` G42; UNIT inference-adapter | no inference calls | Approved budget (R29) | PASSED |
| G43 | Merchant contract pricing and versioned quotation | finance | merchant agreement | Hold → adjudicate with agreement price | Charge uses the agreement-priced snapshot, superseding the hold | passed | SQL 70 "G43" | local | — | PASSED |
| G44 | Recurring merchant orders and consolidated route | merchant, ops | recurring schedule | Generate idempotently → quote → plan | One order per occurrence; planned in window; consolidated with others | passed | `scenarios.test.ts` G04, G03; UNIT pilot pack | local | — | PASSED |
| G45 | Founder-only capacity constraint | founder | scenario A | Simulate founder-only operation | Capacity bound shown; target unreachable reported honestly | passed | UNIT founder-economics "A founder-only, B mixed, C non-driving" | SIMULATED | — | PASSED (simulation) |
| G46 | Mixed-capacity founder income reconciliation | founder | scenario B | Simulate mixed; reconcile driving pay and distribution capacity | No double counting; claim50 holds=false reported | passed | UNIT founder-economics; SQL 80 | SIMULATED | Real ledger (R42) | PASSED (simulation) |
| G47 | Consistent expense assumption propagation | founder | assumption versions | Change active version | All consumers use one active version | passed | UNIT founder-economics (pilot pack); SQL 80 | local | Real invoices (R43) | PASSED |
| G48 | Database restoration and evidence verification | ops | seeded DB plus synthetic day | Dump → restore into a fresh cluster → validate | 68 tables / 1,017 rows match; ledger 17 entries balanced; schema fingerprint equal; evidence refs checked (1 verified, 10 not in source storage) | passed (2,338 ms total) | `scripts/backup-drill.sh`; `docs/execution/evidence/backup-drill-latest.json`; CI step | disposable clusters | Hosted PITR (R07) | PASSED (local/CI); hosted BLOCKED |
| G49 | Full synthetic San Antonio operating day | merchant ×2, ops, couriers, finance | seeded DB; 10 synthetic orders | Book (idempotent) → quote → plan → revalidate/offer/accept → run routes → one failed attempt → return → settle → drain worker → alerts | All orders routed; distance quality APPROXIMATE disclosed; single assignment; custody 2 per order + 1 return; courier pay once per route; revenue = quotes; trial balance 0; no open orders; no dead letters | passed | `tests/integration/z-operating-day.test.ts` (6 tests) | local synthetic | Staging rehearsal (R49) | PASSED (local) |
| G50 | Pilot launch remains blocked without mandatory evidence | HQ | empty register | Read gates → attempt GO → record provenance-less PASS → record NO-GO | Every gate NO-GO/ineligible; GO refused naming missing items; PASS without provenance refused; NO-GO snapshot lists missing items; append-only; audited | passed | SQL 98 (G50 rows); `tests/e2e/wave-e-readiness.spec.ts` | local | Human verifiers | PASSED |
