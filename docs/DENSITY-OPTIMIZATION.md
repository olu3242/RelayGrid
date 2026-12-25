# Delivery density (B62)

`src/domains/simulation/density-experiment.ts` runs the **real planner** (`src/domains/routing/optimizer`: cheapest insertion, relocate resequencing, capacity, precedence, windows, max detour 1.6×, 180-minute cap) and the **real pricing engine** (price, courier floor and formula pay, minimum contribution) on seeded San Antonio demand. Tests: `tests/unit/density-b62.test.ts` → `docs/execution/evidence/density-before-after.json`.

**Label:** SIMULATED demand; distances APPROXIMATE (haversine × 1.30, no road network — L28). Empty-mile figures are modelled, **not measured attainment**.

## Identical demand

A seed fixes everything: merchants (8, placed in Downtown, Medical Center, Airport, Stone Oak, Northwest and South), Zipf merchant mix, 40 orders/day for 5 days, 65% scheduled (two-hour AM/PM windows) and 35% immediate (75-minute promise), 8% cross-city drop-offs, a 14-mile service boundary and 5 couriers. Both policies receive the same orders; the test asserts it.

## Policies

| Lever | Before | After |
|---|---|---|
| Consolidation (multi-stop, per time slot) | one order per route | `planRoutes` per slot (≤ 6 orders) |
| Courier choice (backhaul matching) | first free courier | least deadhead from where the courier actually is |
| Positioning | all couriers start Downtown | starts spread by merchant-zone demand |
| Economic gate failure | reject (immediate singles may be repriced ≤ 1.5×) | same, plus **repair**: drop the lowest-price order, re-plan the rest, offer the dropped order alone |

In both, couriers are where their last route ended, pay is `max(formula, floor)` on deadhead + loaded miles and engaged minutes, and the end-of-day drive home is counted as empty and unpaid. Each lever can be switched on alone on the same demand (attribution test).

## Results (seeds 7 / 11 / 23)

| Measure | Before | After |
|---|---|---|
| Orders served (of 200 demanded) | 48 / 39 / 42 | 102 / 109 / 107 |
| Rejected by the contribution gate | 116 / 135 / 125 | 63 / 65 / 56 |
| Outside service boundary (identical in both) | 31 / 24 / 32 | 31 / 24 / 32 |
| No courier in time | 5 / 2 / 1 | 4 / 2 / 5 |
| Deliveries per engaged hour | 1.26 / 1.30 / 1.21 | 1.50 / 1.60 / 1.58 |
| Empty-mile share (modelled) | 0.489 / 0.553 / 0.516 | 0.477 / 0.498 / 0.507 |
| Contribution per **demanded** order | 88¢ / 68¢ / 85¢ | 210¢ / 218¢ / 234¢ |
| Courier mean net per engaged hour | $21.00 / $20.90 / $20.99 | $20.97 / $20.90 / $20.94 |
| Top-merchant share of served orders | 0.583 / 0.385 / 0.571 | 0.500 / 0.450 / 0.449 |

The demand buckets (served, outside boundary, unroutable, no courier, rejected) always add up to the demand; contribution is also reported per demanded order, so rejecting demand cannot make the after policy look better.

## Tradeoffs reported by the run

- **Delivery slack collapses** from about 45 minutes to 0–2 minutes: consolidated routes run up to their windows. Any merchant delay above that slack becomes a late delivery. This is the main cost of density.
- Courier net per engaged hour falls by 0–5¢. It is still at or above the $20 floor on every route, and pay over floor is never negative. Total courier pay rises, because more orders are served.
- Seed 11: served demand is more concentrated (top merchant 0.45 vs 0.385).

## What this does not show

- **Empty miles stay near 50%**, far above the ≤ 20% courier target. Consolidation removes empty legs inside routes but adds deadhead between routes. The largest part is the unpaid end-of-day return (182–297 modelled miles per 5 days). Candidate levers that are not built: return-trip matching (backhaul *orders*), courier home zones near demand, shift ends at the last drop-off zone.
- About a third of demand is still refused at pilot pricing: these distances do not clear the minimum contribution even after repair. That is a pricing and density finding for the founder, not a planner defect.
- Deferral to a later window, live traffic and road-network distances are not modelled (`modelled` flags in the evidence).

Earlier B24 aggregate model: `simulate()` with `DENSITY_POLICY_V1` in `src/domains/simulation/sim.ts`; it remains for founder sweeps.
