# Future state (after B56–B70)

These are the target states that the current evidence does not reach yet, in the safest order. Each step names the limitation or blocker it closes and the evidence it would produce.

None of these is started by this branch. Steps marked with **F** need a founder decision, access or a contract.

## Phase 1: hosted staging (closes BLK-001, L1, L3, L30)

1. **F:** restore project access and provide a read-only database role.
2. Run `scripts/hosted/verify-readonly.ts` and review the drift report (`HOSTED-VERIFICATION.md` §3).
3. **F:** approve the hosted apply of `supabase/migrations/` to a staging project, following RUNBOOKS §1. This is never done on production.
4. Deploy the app and one worker to staging.
5. Repeat identity rows 1–14 with a founder-created test identity.
6. Repeat the B68 load and soak tests, and the B69 rehearsal, against staging. Classify the results as VERIFIED_STAGING.
7. Add an external uptime monitor on `/api/ready` (L30, R11).

## Phase 2: measured distances (closes L28, part of L31)

- Build an OSRM Texas extract (`scripts/osrm/verify-local.sh OSM=…`). download.geofabrik.de is now on this environment's allowlist.
- Compare APPROXIMATE and ROAD_NETWORK_LOCAL distances for the seven San Antonio pairs.
- Re-run density (B62) and the rehearsal (B69) with road distances.

## Phase 3: throughput (closes L32 and the 3 deliveries/h and ≤ 20% empty-mile targets)

- Capacity-aware batching: plan routes against courier free time and the home → first-pickup leg, not only against ready demand.
- Re-measure with the B69 harness, on identical demand, before and after the change. The change is accepted only if the courier floors (B61) still hold.

## Phase 4: founder decisions that change automation

| Item | Decision needed | Unblocks |
|---|---|---|
| D-047 | Courier target measured per working hour or per engaged hour | L26 compensation policy |
| L33 | Settle automatically on verified proof, or align the WF10 SLA with the settlement cadence | Removes founder queue noise |
| L23 | Put the operating-day close (WF20) on the worker tick | Removes a manual daily step |
| L25/L16 | Staff and train a backup operator | Continuity drill |

## Phase 5: providers (closes BLK-003, BLK-004, L29)

- **F:** select a payment processor and a screening provider.
- Run their no-cost sandboxes through the existing webhook route and inbox (B66). This is AUTOMATED_SIMULATED_PROVIDER today and would become VERIFIED_SANDBOX.
- Add a scheduled provider pull to reconciliation.

## Phase 6: commercial validation (closes BLK-006, R16)

- Hold at least three founder-led merchant price conversations, recorded as pipeline evidence (B67). There is no automated outreach.
- Pricing v2 remains a hypothesis until then. The 70/18/12 allocation is never binding.

## Phase 7: certification (closes BLK-002)

- External security, legal and insurance review.
- Only after that are a controlled pilot gate review (`readiness_gate_status()`) and real transactions considered. Each step needs separate founder authorization.

## Autonomy trajectory

Agents stay advisory or governed. The 13 event subscriptions and 10 timers in `AUTOMATION-INVENTORY.md` are the substrate.

Moving any step from ASSISTED to AUTOMATED_LOCAL needs all of the following:
- a policy version;
- a guard in the database;
- an audit event;
- an integration test that drives it from its upstream event, not from a direct handler call.

Actions agents can never take on their own (pricing, pay, money, permissions, dispatch, communications) stay behind human approval.
