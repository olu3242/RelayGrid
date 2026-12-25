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
