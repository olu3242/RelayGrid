# San Antonio pilot

| Item | State |
|---|---|
| Territory | San Antonio (seed territory `20000000-…0001`); service coverage by postal code (D-006) |
| Gate status | **every gate is NO-GO** (`readiness_gate_status()`); controlled pilot requires UAT, which requires hosted staging (BLK-001) |
| Data | synthetic only. No real customer orders, live dispatch, real payments, payouts or background checks (NO-GO) |
| Economics | SIMULATED. Break-even ≈ 12 deliveries/day. The $6,500/month founder target needs about 50 deliveries/day across ≈ 9 merchants |
| Rehearsal | G49 synthetic operating day passes locally. A hosted rehearsal (R49) is not run |

## Path to a controlled pilot (gate order)
1. **local_development:** record CI evidence for R01, R04, R05 and R08.
2. **integrated_demo:** R30, R32, R34, R35, R48 (CI evidence).
3. **merchant_discovery:** R24 privacy policy. Each conversation is founder-authorized.
4. **pricing_validation:** R16, R36 (production evidence from conversations).
5. **hosted_staging:** BLK-001 cleared, then R02, R03, R06, R07, R25–R27, R31, R33.
6. **uat:** R09, R11, R13, R28, R45–R47, R49, plus a UAT-HANDBOOK sign-off.
7. **controlled_pilot:** counsel, insurance and entity (R19, R21, R23); providers (R14, R15, R17); staffing (R10); anchor merchant (R22); commitments (R37); working capital (R44); independent approval (R50).

Each gate is recorded with a rationale and commit by a platform owner/admin. Nothing advances automatically.
