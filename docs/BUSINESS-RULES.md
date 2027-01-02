# Business rules catalog

Every rule below is enforced in the database unless marked TS. The TS engines propose; the DB re-checks.

## Money
- **BR-M1:** all amounts are integer cents, with deterministic rounding (half-up in engines; exact remainder distribution when splitting route pay across orders).
- **BR-M2:** the ledger is double-entry, append-only and idempotent per key. Corrections are reversals, and each entry can be reversed at most once.
- **BR-M3:** payments and payouts are simulated. Every money RPC refuses to run unless `payments_mode='simulation'`.
- **BR-M4:** tips go 100% to the courier (account 2300) and never count toward compensation floors.

## Pricing — `pilot-pricing-v2` (active; a hypothesis, D-016)
- **BR-P1:** price = $9.99 base + $1.75 per loaded mile + $3.50 per extra stop + $1.00 per extra package + heavy surcharge ($3.00 above 9 kg); express ×1.5; wait $0.40/min after 5 min. Minimum $11.99.
- **BR-P2:** a quote is immutable and expires. Confirmation requires an unexpired, economically viable quote (contribution after courier floor pay, processing 2.9% + $0.30, insurance $0.35 and reserve 2%).
- **BR-P3:** retired policies cannot be used for new quotes.
- **BR-P4:** the 70/18/12 split is a simulation hypothesis only and is never active (D-002).

## Courier compensation — `pilot-courier-comp-v2`
- **BR-C1:** guaranteed pay = max(formula, floors).
  - Formula: $3.00 + $0.70/mi + $0.20/min + $1.00 per extra stop.
  - Floors: $7.00 per route, $1.10/mi, and $20/h estimated net after vehicle cost ($0.32/mi default), counting repositioning beyond 5 unpaid miles and waits beyond 15 min.
  - Tips are excluded.
- **BR-C2:** offers below any floor are rejected by `create_route_offer`.
- **BR-C3:** a route must keep a minimum contribution of max($1.00, 10% of revenue) at the offered pay.
- **BR-C4:** every offer discloses guaranteed pay, miles, pickup miles, stops, minutes, estimated hourly, zones, package requirements and maximum expected wait, all before acceptance.
- **BR-C5:** declining an offer carries no penalty. Rejection history is excluded from ranking and eligibility.
- **BR-C6:** returned orders pay the courier their route share in full for the attempt and return (D-020).

## Dispatch and capacity
- **BR-D1:** eligibility requires: profile active, account active, documents and insurance verified, eligibility not expired, organization active. Synthetic verification is accepted only where `allow_synthetic_verification` is set.
- **BR-D2:** availability windows cannot overlap. Capacity reservations exclude double-booking. Completing a route releases the courier at completion time (D-021).
- **BR-D3:** offer acceptance is race-safe: exactly one courier is assigned and competing offers are withdrawn.
- **BR-D4:** live dispatch is disabled (`dispatch_mode='simulation'`).

## Orders and custody
- **BR-O1:** order status changes follow `app_private.order_transitions` with actor scopes. Reason-required transitions are enforced.
- **BR-O2:** picked_up requires a pickup scan or photo. With *Scan at pickup and drop-off* on, an order with labels also needs every parcel scanned at pickup, and what was scanned there scanned again before delivered; a photo with a note replaces a label that cannot be read.
- **BR-O3:** delivered requires the order's proof policy to be satisfied: a photo by default, plus a signature or PIN if configured.
- **BR-O4:** a failed attempt at the door requires a failed-attempt photo. A return requires a hand-off record (D-019).
- **BR-O5:** evidence is SHA-256 hashed with an order-scoped storage path. Capture is idempotent per client event id and accepted within a 72-hour offline window.
- **BR-O6:** the delivery PIN locks after 5 failed attempts.
- **BR-O7:** order creation is idempotent per key. Recurring generation is idempotent per schedule and date, in America/Chicago local windows.

## Exceptions
- **BR-E1:** each severity has an SLA due time. Recovery attempts are bounded, and failures escalate severity.
- **BR-E2:** resolution requires a root cause and a resolution.
- **BR-E3:** negative feedback (≤2) opens an exception.

## AI agents
- **BR-A1:** agents propose; deterministic RPCs execute.
- **BR-A2:** forbidden for every agent: pricing-policy change, ledger transfer, payout, agent-policy change, live dispatch. Such a proposal can only be stored as denied.
- **BR-A3:** the kill switch requires a reason. Each run records mode (currently `simulated`), cost, confidence and evidence.

## Communications
- **BR-N1:** notifications are captured, never sent. There is no `sent` status; marketing exists only as `draft`.
- **BR-N2:** merchant interest requires consent. Responses never reveal whether an email already exists. Submissions are capped globally per minute.

## Working hours and zones
- **BR-W1:** a turn at work (`work_sessions`) is over at its planned end or when ended, whichever is first; no background job is needed. A courier's turn and their published hours are kept in step.
- **BR-W2:** only the courier starts their hours. Dispatch may end them, with a reason. Ending expires open offers and keeps accepted routes.
- **BR-W3:** one ZIP code is served by one open zone. Only the owner opens a zone; opening one with something missing needs a written reason of 15 characters or more.
- **BR-W4:** a zone with a plan refuses an order outside its hours, beyond its longest distance (road-mile estimate, when both places are known) or above its daily limit. Returns are exempt, and a booked order is never stopped by a later change.

## Certification
- **BR-R1:** readiness PASS requires at least 20 characters of evidence plus a verifier. Missing evidence never becomes PASS.
- **BR-R2:** independent territory licensing and sales are disabled (D-003).
