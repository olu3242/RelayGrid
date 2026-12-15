# Seven-day integrated rehearsal (B69)

**Result.** All three operating models completed seven consecutive operating days, three runs each. Every run passed all 69 daily checks with no harness errors. Nothing was blocked. The rehearsal found three product defects, now fixed (§5). It also showed that no model meets every courier target: deliveries per engaged hour are about 2.3 against a target of 3, and empty miles are about 20–23% against a target of ≤ 20%. Under the assumptions in §2, the smallest configuration that meets the founder income target without the founder driving is **Model C** (§7).

## 1. What ran

`scripts/rehearsal/seven-day.ts` drives the real system: migrations, RPCs, RLS, the worker's `tick()` (outbox, timers, recurring generation, alerts, interventions), the planner and dispatch services, pricing, custody, the ledger, settlement batches, payouts and the provider-callback inbox. It runs on a disposable PostgreSQL database whose clock is controlled with libfaketime (`RG_CLOCK`, `scripts/with-db.sh`). State persists from day to day. A week is never produced by multiplying one day by seven.

- **Week:** Mon 2027-02-08 to Sun 2027-02-14, America/Chicago. Sunday is Valentine's Day: demand ×1.3, florist demand ×2.5.
- **Fixtures** set up prerequisites only: merchant organisations and owners, verified courier profiles, and consent to synthetic screening (through `request_screening` and `record_screening_result`). Every downstream record (orders, quotes, routes, offers, custody, journals, payouts, interventions) is created by the product's own functions.
- **Operating practice** follows RUNBOOKS:
  - Planning waves run hourly from 08:30 to 15:30. Operations also re-plans whenever a courier frees up.
  - Offers go to the top three ranked couriers.
  - Finance settles at 13:15 and at close, then runs the day's settlement batch.
  - The founder works the intervention queue each evening, then closes the day.
  - The worker ticks every 15 minutes and every 2 hours overnight. Its idle-loop heartbeat is modelled between ticks, except while it is deliberately stopped.

| Model | Merchants | Demand/day | Couriers (hours) |
|---|---|---|---|
| A — LEAN | 3 (florist, bakery, retailer) | 10–15 | founder 08:30–17:30 |
| B — MIXED | 6 (+ print shop, office supplies, auto parts) | 25–40 | founder; flex1 09:00–14:00; flex2 12:00–18:00 |
| C — SUSTAINABILITY | 12 (two of each category) | 50–70 | full1–3 (≈ 9–10 h); flex1; flex2 |

| Day | Scenario injected (all through product functions) |
|---|---|
| 1 | Normal operations. Recurring schedules: bakery Mon–Sat, office supplies Mon/Wed/Fri |
| 2 | Merchant delays: 25% of orders are released late, the courier waits 20 min, waiting is recorded |
| 3 | Capacity shortage: the top-ranked courier declines without penalty; one courier is absent (the founder works a half day in A) |
| 4 | Delivery exceptions: about 30% of orders fail at the door (recipient unavailable or wrong address) and go through `report_delivery_failure`, then either a return (`return_handoff`, `assess_return`) or redelivery with an address correction, billed to the merchant per D-020 |
| 5 | Technology interruption: one courier is offline mid-route and later syncs through `apply_offline_transition`; the worker is stopped 10:00–13:00; HQ is refreshed while it is down; the 10:30 wave runs with routing down (APPROXIMATE routes, disclosed) |
| 6 | Financial exceptions: a payment authorised but not captured (provider delay); callbacks out of order, then duplicated; a refund sent twice; a dispute; one delivered order not settled (recovered from the queue) |
| 7 | Peak plus weekly close: the dispute is won; each payment intent is reconciled; payouts are approved, then submitted and settled by provider callback; founder briefing; next week's recurring orders are already generated |

**Daily checks.** These run on the database after every close:
- orders reconcile: every order is in a known state, and rescheduled orders are carried forward;
- capacity reservations match live routes;
- custody: every delivery has a pickup scan and proof, and every return has a hand-back;
- journals balance and the trial balance is zero;
- no duplicate financial effects;
- due outbox jobs are processed or escalated;
- future jobs are scheduled, which is legitimate and not required to be empty;
- open cases carry forward.

Day 7 has nine checks because there is no next day to carry orders to.

## 2. Evidence classes and assumptions

| Class | In this rehearsal |
|---|---|
| Measured road network | **None.** All distances are APPROXIMATE: haversine × 1.3, the planner's fallback. No road measurement is claimed |
| Estimated routing | Route plans, ETAs, loaded miles, and empty miles. Empty miles are repositioning from home to first pickup, between routes, and back home on the same basis |
| Synthetic provider behaviour | Payments and payouts use the simulated provider and its callbacks. Screening is `SIMULATED_CLEAR`. Notifications are captured only, never sent |
| Real external evidence | **None** |

Assumptions:
- Vehicle cost is 30¢/mile, used only for estimated courier net.
- Fixed costs are the active registry rows / 28 days.
- Founder workload is modelled, not logged. It is minutes per recorded human action (the `MINUTES` table in the script; for example planning run 5, intervention 5, settlement pass 15, close 15) plus the founder's own route time.
- The monthly figure is one week × 52/12, and that week includes the Valentine's peak.
- Demand is reproducible: each model and day uses named seeded streams. Execution varies run to run, because planner tie-breaks follow database-generated IDs and the database clock advances in real time between events. Figures are therefore ranges over three runs (`seven-day-summary.json`).

## 3. Weekly results

| Week (3 runs, min–max) | A — LEAN | B — MIXED | C — SUSTAINABILITY |
|---|---|---|---|
| Requested | 90 | 248 | 414 |
| Completed | 73 | 190–198 | 351–354 |
| Carried to next day (deferrals) | 59–63 | 145–178 | 175–201 |
| Failed attempts | 5–6 | 9 | 19 |
| Routes | 13 | 32–33 | 60–68 |
| Engaged courier hours | 30.9–31.4 | 81.2–83.5 | 149.8–153.1 |
| Deliveries per engaged hour | 2.32–2.37 | 2.34–2.39 | 2.29–2.36 |
| Empty miles (estimated) | 19.9%–20.7% | 20.7%–22.9% | 20.4%–23.2% |
| Revenue | $1,418–$1,443 | $3,575–$3,720 | $6,523–$6,593 |
| Courier gross (ex tips) | $741–$769 | $2,022–$2,073 | $3,681–$3,768 |
| Platform contribution | $674–$687 | $1,552–$1,647 | $2,756–$2,906 |
| Fixed allocation | $140 | $140 | $140 |
| Operating profit | $534–$547 | $1,412–$1,507 | $2,616–$2,766 |
| Founder driving pay | $741–$769 | $1,135–$1,180 | $0 |
| Founder earnings (week) | $1,278–$1,303 | $2,547–$2,687 | $2,616–$2,766 |
| Founder earnings (week × 52/12) | $5,538–$5,645 | $11,037–$11,644 | $11,335–$11,984 |
| Founder workload (modelled, incl. driving) | 51.9 h–52.6 h | 78.2 h–80.3 h | 46.6 h–47.3 h |
| Interventions opened / resolved | 66–67 / 44–45 | 162–167 / 115–117 | 270–293 / 180–183 |
| Daily checks passed | 69 / 69 | 69 / 69 | 69 / 69 |
| Harness errors | 0 | 0 | 0 |

Revenue and courier pay come from the ledger (accounts 4000/4100 and 5000). Cash moves on Day 7: captured funds sit in processor receivable (1200) until each intent is reconciled at weekly close. The receivables column in §4 is merchant AR (1100).

## 4. Couriers against their targets (≥ $20/h excluding tips, ≥ 3 deliveries/h, ≤ 20% empty miles)

| Courier | Deliveries | Available h | Engaged h | Utilization | Gross / engaged h | Gross / available h | Deliveries / engaged h | Empty miles |
|---|---|---|---|---|---|---|---|---|
| A · founder | 73 | 58.5 | 30.9–31.4 | 53–54% | $23.94–$24.44 | $12.66–$13.14 | 2.32–2.37 | 19.9–20.6% |
| B · founder | 102–114 | 63.0 | 45.4–47.2 | 72–75% | $24.88–$25.02 | $18.01–$18.73 | 2.25–2.42 | 16.9–18.7% |
| B · flex1 | 45–52 | 35.0 | 18.8–20.5 | 54–59% | $23.93–$24.37 | $12.87–$14.30 | 2.24–2.53 | 27.0–32.1% |
| B · flex2 | 37–41 | 36.0 | 15.3–17.5 | 42–49% | $25.28–$25.50 | $10.76–$12.30 | 2.34–2.57 | 18.1–29.2% |
| C · full1 | 89–100 | 70.0 | 39.7–41.9 | 57–60% | $24.39–$24.79 | $14.06–$14.60 | 2.24–2.39 | 19.1–21.8% |
| C · full2 | 81–83 | 70.0 | 34.3–37.5 | 49–54% | $24.43–$24.92 | $12.07–$13.10 | 2.21–2.36 | 20.4–23.6% |
| C · full3 | 89 | 63.0 | 34.5–35.7 | 55–57% | $24.14–$24.27 | $13.23–$13.75 | 2.49–2.58 | 20.1–22.7% |
| C · flex1 | 47–50 | 35.0 | 19.3–22.3 | 55–64% | $25.11–$25.58 | $13.87–$16.10 | 2.24–2.43 | 22.9–27.8% |
| C · flex2 | 43–46 | 36.0 | 17.9–19.1 | 50–53% | $24.40–$24.61 | $12.13–$12.96 | 2.30–2.46 | 20.9–26.0% |

- **Per engaged hour,** every courier earns $23.9–$25.6 excluding tips. That clears $20 with margin, and the database floors held on every offer.
- **Per available hour,** pay is $10.8–$18.7, because couriers are on routes for only 42–75% of their availability. Whether the $20 target applies per working hour is open founder decision **D-047**. On that basis no model passes.
- **Deliveries per engaged hour** are 2.2–2.6 in every model. No courier reaches 3.
- **Empty miles** are 17–32% per courier and 20–23% per model. Flexible couriers, with short windows and far homes, are worst.

### Model A: daily (run 3)

End of week: closed 2, ready_for_pickup 15, settled 73. Recurring orders already generated for next Monday: 1. Payout instructions: 7 PAID.

| Day | Scenario | Req | Done | On time | Failed | Return % | Carried | Del/h | Empty % | Revenue | Courier gross | Op. profit | Cash / receivable | Interventions opened / resolved | Workload | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | normal | 13 | 11 | 100% | 0 | 0 | 2 | 2.57 | 32.9 | $224 | $105 | $99 | $0 / $224 | 5 / 4 | 6.0 h | 10/10 |
| 2 | merchant delays | 12 | 8 | 100% | 0 | 0 | 6 | 1.94 | 16.4 | $145 | $96 | $29 | $0 / $145 | 7 / 5 | 6.0 h | 10/10 |
| 3 | capacity shortage | 13 | 8 | 100% | 0 | 0 | 11 | 2.7 | 22.9 | $142 | $72 | $50 | $0 / $142 | 2 / 2 | 4.8 h | 10/10 |
| 4 | delivery exceptions | 13 | 11 | 100% | 3 | 8.3 | 12 | 1.98 | 12.1 | $218 | $134 | $63 | $0 / $218 | 13 / 7 | 9.4 h | 10/10 |
| 5 | technology interruption | 14 | 11 | 100% | 3 | 8.3 | 14 | 1.94 | 11.9 | $232 | $138 | $73 | $0 / $252 | 19 / 10 | 9.9 h | 10/10 |
| 6 | financial exceptions | 11 | 8 | 100% | 0 | 0 | 17 | 3.02 | 37 | $163 | $56 | $87 | $0 / $302 | 10 / 4 | 6.0 h | 10/10 |
| 7 | peak and weekly close | 14 | 16 | 93.8% | 0 | 0 | 0 | 2.82 | 19.2 | $304 | $139 | $146 | $338 / $349 | 11 / 12 | 9.9 h | 9/9 |

Largest modelled workload items, excluding driving: `planning_run` ×56 (4.7 h); `settlement_review` ×14 (3.5 h); `intervention_worked` ×29 (2.4 h); `replan_unaccepted` ×108 (1.8 h); `daily_close` ×7 (1.8 h); `requote_carried` ×62 (1.0 h).

### Model B: daily (run 3)

End of week: closed 6, ready_for_pickup 44, settled 198. Recurring orders already generated for next Monday: 2. Payout instructions: 20 PAID.

| Day | Scenario | Req | Done | On time | Failed | Return % | Carried | Del/h | Empty % | Revenue | Courier gross | Op. profit | Cash / receivable | Interventions opened / resolved | Workload | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | normal | 37 | 25 | 96% | 0 | 0 | 12 | 2.2 | 22.6 | $483 | $296 | $167 | $0 / $483 | 12 / 11 | 9.2 h | 10/10 |
| 2 | merchant delays | 37 | 27 | 92.6% | 0 | 0 | 22 | 2.35 | 13.7 | $547 | $280 | $247 | $0 / $547 | 27 / 14 | 8.8 h | 10/10 |
| 3 | capacity shortage | 37 | 25 | 96% | 0 | 0 | 34 | 2.67 | 23.4 | $428 | $235 | $172 | $0 / $428 | 12 / 12 | 10.1 h | 10/10 |
| 4 | delivery exceptions | 28 | 23 | 100% | 4 | 11.5 | 36 | 2.06 | 22 | $436 | $273 | $143 | $0 / $436 | 23 / 12 | 11.2 h | 10/10 |
| 5 | technology interruption | 31 | 27 | 96.3% | 3 | 6.9 | 38 | 2.11 | 19.2 | $521 | $320 | $181 | $0 / $531 | 30 / 20 | 13.2 h | 10/10 |
| 6 | financial exceptions | 32 | 33 | 97% | 1 | 2.9 | 36 | 2.61 | 24.7 | $595 | $298 | $277 | $0 / $669 | 33 / 20 | 13.5 h | 10/10 |
| 7 | peak and weekly close | 46 | 38 | 92.1% | 1 | 0 | 0 | 2.59 | 19.7 | $711 | $371 | $320 | $911 / $736 | 30 / 26 | 14.3 h | 9/9 |

Largest modelled workload items, excluding driving: `replan_unaccepted` ×331 (5.5 h); `intervention_worked` ×65 (5.4 h); `planning_run` ×56 (4.7 h); `settlement_review` ×14 (3.5 h); `requote_carried` ×178 (3.0 h); `intervention_escalated_again` ×53 (1.8 h).

### Model C: daily (run 3)

End of week: closed 8, ready_for_pickup 55, settled 351. Recurring orders already generated for next Monday: 4. Payout instructions: 33 PAID.

| Day | Scenario | Req | Done | On time | Failed | Return % | Carried | Del/h | Empty % | Revenue | Courier gross | Op. profit | Cash / receivable | Interventions opened / resolved | Workload | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | normal | 56 | 42 | 95.2% | 0 | 0 | 14 | 2.27 | 24.7 | $790 | $445 | $324 | $0 / $790 | 17 / 16 | 3.0 h | 10/10 |
| 2 | merchant delays | 58 | 44 | 100% | 0 | 0 | 28 | 2.45 | 28 | $803 | $444 | $339 | $0 / $803 | 26 / 19 | 3.3 h | 10/10 |
| 3 | capacity shortage | 52 | 43 | 86% | 0 | 0 | 37 | 2.52 | 27.7 | $773 | $437 | $316 | $0 / $773 | 26 / 22 | 5.6 h | 10/10 |
| 4 | delivery exceptions | 58 | 54 | 92.6% | 14 | 10 | 35 | 1.95 | 23.4 | $1,068 | $682 | $366 | $0 / $1,068 | 51 / 24 | 11.7 h | 10/10 |
| 5 | technology interruption | 64 | 60 | 96.7% | 5 | 3.2 | 37 | 2.27 | 20.6 | $1,148 | $646 | $482 | $0 / $1,228 | 66 / 41 | 8.4 h | 10/10 |
| 6 | financial exceptions | 58 | 54 | 96.3% | 0 | 0 | 41 | 2.44 | 19.2 | $938 | $537 | $381 | $0 / $1,174 | 52 / 28 | 6.7 h | 10/10 |
| 7 | peak and weekly close | 68 | 54 | 94.4% | 0 | 0 | 0 | 2.31 | 20.8 | $1,004 | $576 | $408 | $1,637 / $1,119 | 32 / 30 | 8.0 h | 9/9 |

Largest modelled workload items, excluding driving: `intervention_worked` ×131 (10.9 h); `replan_unaccepted` ×286 (4.8 h); `planning_run` ×56 (4.7 h); `settlement_review` ×14 (3.5 h); `requote_carried` ×192 (3.2 h); `delivery_exception` ×19 (3.2 h).


## 5. Defects found and fixed

| # | Defect (found by the rehearsal) | Effect | Fix | Test |
|---|---|---|---|---|
| 1 | A route finishing after its reserved window stretched its reservation to the finish time, overlapping the courier's next reservation | The courier's final delivery scan, or a return or recovery that completed the route, failed on the exclusion constraint. Day 5 of Model A and Day 4 of Model C stalled | `app_private.maybe_complete_route` records the overrun up to the next commitment and emits `route.overran`. It is the single completion path, so `route.completed` is kept (D-051). Migration `20261223080000` | `99_b69_reservation_overrun` (7 assertions; fails without the fix) |
| 2 | Returned orders close through `settle_returned_order` without revenue recognition, by design (D-020). The daily close and the batch reconciliation counted them as "settled without revenue" | Every close after any return was marked unreconciled and opened a spurious FINN reconciliation case (WF20 "stuck at difference") | One shared `app_private.settled_without_revenue()` excludes the return path. The close also reports `returns_closed`. A delivered order settled without revenue is still a difference. Migration `20261223090000` | `99_b69_reservation_overrun` (4 assertions) |
| 3 | An overdue intervention was escalated again on every refresh after the founder acknowledged it | Items cycled between acknowledged and escalated all day, emitting `intervention.escalated` each time. In Model C this was about 740 re-acknowledgements, or about 25 modelled founder hours in a week | Escalation is once per item (`escalated_at is null`), as D-050 intended. Migration `20261223100000` | `99_b68_interventions` (+2 assertions; fails without the fix) |

The harness itself was corrected so that it does not distort the result:
- the worker drains back to back while busy, as `runWorker` does;
- a heartbeat is modelled while the worker is idle;
- the settlement cadence follows RUNBOOKS (daily);
- routes that are unaccepted, or that have no free courier, are released and re-planned;
- payouts are not held for want of synthetic screening;
- random draws are deterministic per stream.

## 6. Findings (open)

1. **Throughput is capped by wave dispatch (L32).** The planner builds routes for all ready demand, regardless of which couriers are free. In C, 172–198 planned routes a week found no free courier and 94–104 were offered but not accepted (couriers already committed in that window). Both were released, re-planned, and orders carried to the next day. Couriers were on routes for about half their available hours. At week end (run 3), 15, 44 and 55 orders (A, B, C) were still ready for pickup and carried into the next week after the Sunday peak.
2. **WF10's 3-hour SLA does not fit daily settlement (L33).** Each delivery made more than three hours before the next settlement pass opens a "stuck" item: about 3–10 a day.
3. **Founder workload is driven by the queue.** In C, without driving, about 11 of the 47 modelled hours are intervention handling and about 9.5 are planning and re-planning. In B the founder also drives about 46 h, for about 80 h in total.
4. **On-time performance** stayed 82–100% per day across all runs, including exception days. Lateness came from merchant delays (Day 2) and carried orders (Days 3 and 7).
5. **Recovery held under every interruption:**
   - the stopped worker was detected from HQ while down (a critical item), and its backlog drained on restart;
   - the offline courier synced without a duplicate effect;
   - out-of-order and duplicate callbacks were parked, then replayed, once;
   - the duplicate refund applied once;
   - the missed settlement was recovered from the queue.

## 7. Smallest sustainable configuration (under §2's assumptions)

| Target | A | B | C |
|---|---|---|---|
| Founder income ≥ $6,500/month | ✗ $5.5–5.6k, including about 31 h of driving | ✓ $11.0–11.6k, including about $4.9–5.1k of driving pay | ✓ $11.3–12.0k, no driving |
| Founder workload | about 52 h (31 h driving) | about 80 h (46 h driving): not sustainable | **about 47 h**, no driving |
| Courier ≥ $20 per engaged hour (ex tips) | ✓ | ✓ | ✓ |
| Courier ≥ $20 per available hour (D-047) | ✗ | ✗ | ✗ |
| ≥ 3 deliveries per engaged hour | ✗ 2.3 | ✗ 2.3 | ✗ 2.3 |
| ≤ 20% empty miles | ≈ (19.9–20.7%) | ✗ | ✗ |

**Model C is the smallest configuration tested that meets the founder income target without the founder driving, and at under 50 modelled hours a week:**
- 12 merchants, about 59 orders/day;
- 3 full-time and 2 flexible couriers, all independent of the founder.

Model B reaches the income only because the founder also drives about 46 h a week. Model A does not reach it. **No configuration meets the courier productivity targets.** The constraint is dispatch efficiency (L32), not demand or price: every quote was viable, and courier pay per engaged hour clears its floor. That makes capacity-aware batching the next lever. It should be re-measured in this rehearsal before the pilot sizes a fleet.

These are synthetic, local, approximate-distance results. They size the operation; they are not commercial evidence (L31).

## 8. Reproduce

```bash
scripts/rehearsal/run.sh
```

That runs A, B and C three times each (about 40 minutes; needs `faketime`). `RUNS=1 scripts/rehearsal/run.sh B` runs one model once. Evidence:
- `docs/execution/evidence/seven-day-{A,B,C}.json` (last run, with per-day metrics, checks, notes and daily-close metrics);
- `seven-day-{A,B,C}-run{1,2,3}.json`;
- `seven-day-summary.json` (ranges).
