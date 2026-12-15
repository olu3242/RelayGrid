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
