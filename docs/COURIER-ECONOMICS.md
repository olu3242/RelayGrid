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

## B74 — true economics and pay protection (L26)

**Components, each shown separately** (offer card, `courier_true_earnings`, `app_private.offer_economics` breakdown):
- guaranteed gross;
- loaded miles (parcel aboard);
- pickup repositioning miles;
- empty miles between stops;
- attributable return miles;
- expected merchant waiting;
- delivery service time;
- vehicle cost, including the return;
- net per engaged hour, net per working hour (including the return), and earnings per available hour.

Tips are excluded from every measure.

**Policy `pilot-courier-comp-v3` (DRAFT, D-047).** v3 is v2 unchanged plus:
- `min_est_net_working_hourly_cents` = 2000. Binding: net after vehicle cost per working hour, where working = engaged + attributable return.
- `attributable_return_bps` = 10000.
- `max_attributable_return_miles` = 10. An unknown position is charged at this cap.
- `expected_wait_minutes_per_pickup` = 3. It counts as engaged time.
- `cancellation`: a free window of 2 minutes after acceptance, a $3.00 minimum before pickup, a $5.00 arrival fee, 5 minutes of included waiting, then 34¢ per minute.

**Why v3 is not active.** A founder pricing decision is needed first. Under v3:
- Every standalone order from 1 to 12 miles is non-viable at `pilot-pricing-v2` list price.
- Batches of 3 or more are viable at every distance; batches of 2 are viable up to 3 miles.
- Modelled capacity dispatch then meets ≥ $20/engaged hour including the return ($21.64–23.03).
- The costs are fewer on-time deliveries and 24–29% less contribution.

Activation goes through `activate_pricing_policy`, which is platform staff only and audited to the person. The remedies are consolidation and repricing (a merchant price change); courier pay is never lowered. The order of remedies is `offerRemediation`: consolidate → reschedule → reprice (human approval) → hold/decline.

**Where it is enforced once active**

| Point | Mechanism |
|---|---|
| Quote | `quote_courier_floor_reasons` applies the working floor with a conservative return bound (loaded + repositioning, shared across the batch) |
| Planning | Route target pay includes waiting and the bounded return |
| Offer and acceptance | `offer_economics`; `min_floor_pay_cents` is the exact closed-form minimum, and dispatch never offers below it |
| Reassignment | A re-offer passes through offer economics. The first courier is compensated by WF15 |
| Return | Attempt and return pay are posted once (G35). The assessment records `after_pickup` as covered |

**WF15 courier compensation** is automated under both v2 and v3, using v3 parameters when active.
- `courier_cancellation_compensation` is append-only and holds one row per assessment key. The journal key is `wf15:<key>`.
- It is subscribed to the order's own events.

| Phase | Compensation |
|---|---|
| Cancelled before pickup, inside the free window | $0 |
| Cancelled before pickup, after the window | max($3, pickup travel at the per-mile floor plus vehicle cost), capped at the guarantee |
| After arrival | $5 + pickup travel + waiting beyond 5 minutes |
| Other orders keep the route | The guarantee is retained, plus only the excess waiting |
| Operations reassignment | Compensated |
| Courier release | Neither penalized nor compensated |
| After pickup, or during return | Cannot be cancelled (custody); covered by attempt + return pay |

Every case uses no v2 parameter that changed: the cancellation parameters come from the active policy when it defines them, else $0.
