# Courier economics

**Courier net per hour** = (guaranteed route pay − vehicle cost) ÷ engaged hours.
- Tips are excluded from every floor and target evaluation.
- Tips are paid 100% to the courier (`record_tip`).

| Target (D-030) | Value | Where enforced / measured | Current evidence |
|---|---|---|---|
| Net per hour, excluding tips | ≥ $20.00 | DB offer floors; planner | Every simulated scenario ≥ $20 (default $21.96/h); real offers NOT_TESTED (R20, R38) |
| Deliveries per courier hour | ≥ 3 | simulation KPI | **Not met in simulation:** 2.19 baseline, 2.58 with the density policy (G25) |
| Empty (deadhead) miles | ≤ 20% | simulation KPI | Met with the density policy (13%; baseline 27%) |
| Contribution on auto-approved routes | > 0 | `revalidate_route_economics` before every offer | Enforced (G26); real routes NOT_TESTED (R39) |

**Safeguards:**
- **Offer disclosure.** Each offer shows pay, miles, minutes and estimated net before acceptance.
- **Free decline.** Declining an offer carries no penalty.
- **Return pay.** A courier is paid for the attempt and the return, exactly once per route (G35).
- **Distances.** Approximate distances never lower the pay basis (D-024).

## B61 — enforcement points and measure definitions

### The measures are not interchangeable
B53 reported "$23.02–$23.54 per route-hour". That figure is **gross guaranteed pay ÷ planner route-hours**. It excludes pickup repositioning, return travel and vehicle cost. Re-measured from the database's acceptance-time economics for the same synthetic rehearsal (`docs/execution/evidence/rehearsal-multi-wave.json`, SIMULATED):

| Measure | Definition | MORNING | MIDDAY | EVENING | Binding? |
|---|---|---|---|---|---|
| Gross per planner route-hour | guaranteed pay ÷ planner minutes | $23.02 | $23.54 | $23.02 | no (legacy KPI) |
| Gross per engaged hour | guaranteed pay ÷ engaged minutes | $22.14 | $22.21 | $22.14 | no |
| **Est. net per engaged hour** | (guaranteed − vehicle − parking − tolls) ÷ engaged hours | **$20.00** | **$20.00** | **$20.00** | **yes — floor ≥ $20.00** |
| Est. net per working hour | as above, but including the unpaid return trip in time and cost | $17.05 | $16.73 | $17.05 | no (KPI) |
| Deliveries per engaged hour | deliveries ÷ engaged hours | 3.43 | 3.36 | 3.43 | no (KPI, target ≥ 3) |

**Definitions**
- **Engaged time** = max(planner minutes, DB drive time + per-stop service) + pickup repositioning.
- **Tips** are excluded everywhere.

**Founder decision needed (D-047 open).** Dispatch pays exactly the floor, so courier net per engaged hour is $20.00. Counting the return trip home, it is ~$17/h. If the $20 target is meant per *working* hour, the floor definition (or the pay formula) must change. This is a policy choice; it was not changed here.

### Where the floors are enforced

| # | Decision point | Enforcement | Evidence |
|---|---|---|---|
| 1 | Quote | `record_quote` recomputes the minimum, per-mile and net-hourly floors from the quote's metrics and the DB's own distance. A quote that misses a floor, has no metrics, or understates distance is **refused** | `99_b61` |
| 2 | Route planning | Planner pay comes from `minimumCourierPay`. The DB replaces an understated planner duration with its drive + service floor | `99_b61`, unit tests |
| 3 | Offer creation | `create_route_offer` → `offer_economics`. Every floor, parking and tolls (`plan.courier_expenses`), repositioning cap, capacity, and the contribution gate | `99_b61`, `50`, `70` |
| 4 | Offer acceptance | `accept_offer` re-checks under the policy active **now**. A failing offer is withdrawn with its reason and `offer.withdrawn` is emitted; the route returns to planning. The courier sees "withdrawn", never a false "accepted" | `99_b61` |
| 5 | Material modification | Committed routes have fixed stops; orders on a route cannot be amended (status ≥ planned). Cancelling an order on an assigned route **keeps guaranteed pay and the courier**, records `economic_detail.material_change` and emits `route.contribution_shortfall` → GUARDIAN | `99_b61` |
| 6 | Reassignment | A reassigned route is re-offered; the new offer clears every floor (point 3) | `wave-f-workflows` (WF14), `70` |
| 7 | Additional-delivery insertion | Not possible by design: plans are recorded only by the planning service, and only for `ready_for_pickup` orders. There is no insertion API to bypass the floors | `99_b61` |
| 8 | Return planning | Attempt pay and return pay are posted exactly once per route (G35); return pay is never reduced | `70` (G30/G31/G35) |

### Scenario results (local DB, SIMULATED)
- A $2 offer for 5 miles fails the minimum ($7), per-mile ($1.10) and net-hourly floors.
- Excessive pickup repositioning beyond 5 miles is refused.
- An understated planner time is replaced by the DB floor.
- Parking and tolls lower net pay, and the same pay then fails.
- Rejection carries no penalty: the courier stays eligible.
- Delayed merchant preparation does not reduce pay or unassign the courier.
- A mid-route cancellation does not abandon custody.
- A stronger policy activated after an offer withdraws that offer at acceptance.

### Gaps (honest)
| Gap | Status |
|---|---|
| Waiting beyond the expected wait after acceptance is **not paid automatically** | Recovery is a finance `post_adjustment` (audited, aal2). This is MANUAL |
| An ops reassignment of an assigned, not-started route cancels the first courier's guarantee | There is no compensation for travel already begun (L26) |
| Parking and tolls are honoured only when the planner supplies them | The planner has no toll/parking data source (NOT_IMPLEMENTED) |
| Return travel is unpaid and only measured | KPI only |
