# Pricing policies

Policies are versioned rows in `public.pricing_policies`. Exactly one is active per kind. Quotes snapshot the policy version, and a quote is immutable once recorded.
- **v1** (`pilot-*-v1`) is **retired** (D-016).
- **v2** is a **hypothesis** until merchants accept it in recorded conversations (R16, R36).
- The 70/18/12 split is a simulation hypothesis only and is never binding (D-002).

## Merchant price — `pilot-pricing-v2`
| Parameter | Value |
|---|---|
| Base | $9.99 (`base_cents` 999) |
| Per loaded mile | $1.75 |
| Minimum price | $11.99 |
| Per extra stop | $3.50 |
| Per extra package | $1.00 |
| Heavy surcharge | $3.00 above 9 kg |
| Express multiplier | 1.5× |
| Included wait | 5 min, then $0.40/min (max expected 15 min) |
| Scheduled discount | 0 bps |

Example: a 5-mile delivery is $9.99 + 5 × $1.75 = $18.74.

## Courier compensation — `pilot-courier-comp-v2`
| Parameter | Value |
|---|---|
| Formula | $3.00 + $0.70 per total mile + $0.20 per minute + $1.00 per extra stop |
| Guaranteed minimum per route | $7.00 |
| Minimum per total mile | $1.10 |
| Minimum estimated net hourly | $20.00 (vehicle cost deducted; **tips excluded**) |
| Default vehicle cost | $0.32/mile |
| Unpaid repositioning assumed (planning) | 5 miles |

The floors are enforced in the database (`create_route_offer`). Regression G06: $2 for 5 miles is rejected on the guaranteed, per-mile and hourly floors (`tests/unit/pricing.test.ts`). Declining an offer never penalizes a courier (G07).

## Return billing — `return-billing-v1`
See RETURN-BILLING.md (D-023).

## Rounding
All amounts are integer cents. Basis points use deterministic half-up rounding in one place (`src/domains/pricing`), mirrored and checked by the integration policy-mirror test.
