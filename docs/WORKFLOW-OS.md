# Workflow OS (B65)

RelayGrid's business processes WF01–WF25 are tracked as **workflow instances** that open, advance and close only from real
transactions and events. No page, test or job writes workflow state directly; database triggers on the business tables and the
outbox emit *signals*, and one engine function turns signals into instances and step runs. This is an observability and
intervention layer over the verified functions: those functions were not rewritten.

Three layers, one database, no new infrastructure:

| Layer | What it is | Where |
|---|---|---|
| Workflow OS | Definitions, versions, steps (with automation class), instances, step runs, monitor, requeue | `20261223010000_b65_workflow_os.sql` |
| Runtime OS | The existing leased outbox + worker (claim, complete, fail, dead letter, requeue) | [RUNTIME-OS.md](RUNTIME-OS.md) |
| Flow orchestration | Event subscriptions: which worker handler or governed agent consumes which topic | [FLOW-ORCHESTRATION.md](FLOW-ORCHESTRATION.md), [EVENT-SUBSCRIPTIONS.md](EVENT-SUBSCRIPTIONS.md) |

## Model

- `workflow_definitions(code, version, name, purpose, aggregate_kind, sla_minutes, entry_points, status)`: one active version per code.
- `workflow_steps`: ordered steps. Each step has:
  - **source/match_value**: the signal that records it, e.g. `order:delivered`, `event:offer.rejected`, `payout:RECONCILED`;
  - **kind**: state / event / human / timer / compensation / external;
  - **automation class**: MANUAL / ASSISTED / PARTIALLY_AUTOMATED / AUTOMATED_LOCAL / AUTOMATED_SIMULATED_PROVIDER / AUTOMATED_VERIFIED_STAGING / BLOCKED_EXTERNAL / NOT_IMPLEMENTED;
  - **flags**: starts, terminal (completed / cancelled), passive (recorded without moving the cursor);
  - **waits_for**: the human or external action the instance waits on;
  - **owner_role**.
- `workflow_instances`: one per aggregate (order, route, courier, prospect, payout, batch, day, readiness item). Carries the
  correlation id, current step, waiting_for, terminal status, outcome and progress timestamps.
- `workflow_step_runs`: one per (instance, step, causation). The causation is the source row (`order_events:<id>`, `outbox:<id>`,
  …), so **a replayed signal is a no-op** (unique constraint + `on conflict do nothing`).

### Engine (`app_private.wf_signal`)
1. Match active steps by source/value.
2. Find the aggregate's open instance. If there is none and the step starts the workflow, open one. Otherwise, attach the step to the latest closed instance as a late step; a closed instance is never reopened.
3. Record the step run idempotently, and advance the cursor unless the step is passive.
4. Recompute the status:
   - **failed** if any step run is dead-lettered;
   - otherwise **completed / cancelled** at the terminal step;
   - otherwise **waiting** while `waiting_for` is set;
   - otherwise **running**.

   An event step is consumed only when the worker finishes its outbox row. A terminal event step closes the instance only then.

### Event-backed steps
An outbox insert records an `event:<topic>` step as **emitted**. Outbox status changes then update the step:

| Outbox status | Step status |
|---|---|
| `done` | **consumed** |
| `pending` after a failure | **retrying** |
| `dead` | **dead_lettered** |

A dead-lettered event therefore makes its workflow **failed** with a visible intervention path. **No event is silently lost.**

## Monitor and intervention

`public.workflow_monitor` (security_invoker, RLS) shows, per instance:
- display status (running / waiting / **stuck** when past the SLA / failed / completed / cancelled);
- current step, next action, owner, retry attempts, outstanding events, dead letters;
- duration and outcome.

**`/app/workflows`** (HQ and operations) renders it:
- KPIs;
- a needs-attention queue: failed first, then stuck, then waiting;
- per-workflow definitions with step automation boundaries;
- recent instances.

`public.workflow_requeue(instance, reason)` replays an instance's dead-lettered events through `requeue_dead_letter`. It is owner/admin only, needs aal2 and is audited. Platform staff see every instance; organization owners, admins and dispatchers see their own. Customers and couriers see none. Clients cannot write.

## Verification evidence (local disposable DB)

`tests/integration/wave-f-workflows.test.ts` drives every observable workflow from its real entry points and writes
`docs/execution/evidence/workflow-verification.json`. `tests/db/99_b65_workflow_os.sql` covers the engine: idempotent replay, orphan
signals, dead letter → failed → requeue → consumed, stuck detection, RLS, no client writes.

| WF | Workflow | Status | Outcome | Steps | Entry points exercised / boundary |
|---|---|---|---|---|---|
| WF01 | Merchant onboarding | completed | onboarded | 10 | submit_merchant_interest → advance_prospect → create_partner_organization → accept_invitation → set_organization_verification → set_merchant_agreement → create_order |
| WF02 | Customer delivery | completed | delivered_and_settled | 13 | create_order → quote → transition_order → planTerritory → accept_offer → custody → settle_order → run_settlement_batch → feedback |
| WF03 | Recurring merchant delivery | running | — | 2 | upsert_recurring_schedule → worker tick `generate_due_recurring_orders` (B67 timer; pause, holiday override, version and per-date log; failures emit `recurring.generation_failed`) — long-running: stays open while the schedule is active; generated orders run WF02 |
| WF04 | Courier onboarding | completed | offered | 10 | create_invitation → accept_invitation → upsert_my_courier_profile → set_courier_verification → request_screening/record_screening_result (simulated) → set_courier_status → set_my_availability → dispatchRoute |
| WF05 | Fleet onboarding | completed | assigned | 5 | seeded fleet org + owner + driver → route assigned to the fleet driver |
| WF06 | Route creation | completed | approved | 2 | planTerritory → revalidate_route_economics |
| WF07 | Dispatch | completed | assigned | 4 | dispatchRoute → accept_offer |
| WF08 | Offer rejection | completed | reassigned | 3 | reject_offer → worker RELAY → accept_offer |
| WF09 | Pickup and custody | completed | in_transit | 4 | transition_order + record_custody_event (courier) |
| WF10 | Delivery completion | completed | eligible | 4 | transition_order + delivery photo + settle_order |
| WF11 | Offline delivery | completed | synchronized | 1 | POST /api/courier/sync → applyCourierEvent → apply_offline_transition — first result applied |
| WF12 | Failed delivery | completed | returning | 4 | report_delivery_failure → recover_failed_order(return) |
| WF13 | Return to merchant | completed | billed | 5 | return_required → custody return_handoff → returned → assess_return → bill_return_assessment |
| WF14 | Courier interruption | completed | recovered | 4 | courier_release_route → dispatchRoute → accept_offer — courier-to-courier custody hand-off is MANUAL (not modelled) |
| WF15 | Order cancellation | completed | cancelled | 1 | transition_order(cancelled) — courier compensation on cancellation NOT_IMPLEMENTED |
| WF16 | Merchant billing | completed | charged | 2 | delivery → settle_order (revenue + receivable) — no invoice document: statement only (NOT_IMPLEMENTED step) |
| WF17 | Courier settlement | completed | reconciled | 8 | run_settlement_batch → (screening) → release_payout_hold → approve_payout → payments webhook (simulated) → reconcile_settlement_batch |
| WF18 | Refund and dispute | completed | adjudicated | 3 | payments webhook (simulated dispute) → open dispute case → resolve_dispute |
| WF19 | Exception escalation | completed | resolved | 5 | open_exception → worker CLARA → acknowledge_exception → resolve_exception |
| WF20 | Founder daily close | completed | briefed | 2 | close_operating_day → worker SAGE |
| WF21 | Agent governance | completed | approved | 3 | business event → worker agent run (escalated) → review_agent_run — an approved recommendation is executed by a person (MANUAL); outcome feedback NOT_IMPLEMENTED |
| WF22 | Document expiration | completed | reinstated | 2 | set_courier_verification(expired) → set_courier_verification(verified) — no expiry reminder timer (NOT_IMPLEMENTED); dispatch-time restriction is automatic |
| WF23 | Provider failure | completed | held_unsafe | 1 | captureFromTemplate(sms) → worker deliverPending — no provider account: reconciliation BLOCKED_EXTERNAL |
| WF24 | Business continuity | not_observable | — | 0 | none — no backup operator is staffed; definition only (NOT_IMPLEMENTED / BLOCKED_EXTERNAL) |
| WF25 | Commercial readiness | completed | pass | 3 | record_readiness_evidence (HQ) — release assessment and independent approval are human steps |

**Environment: local disposable database (VERIFIED_LOCAL).** Payments and screening are simulated providers; nothing here is
hosted or staging verification.

### 15-point automation verification: how each point is met

| # | Point | Evidence |
|---|---|---|
| 1 | Trigger through the actual entry point | Each test starts from the production RPC, route handler or service: `create_order`, `POST` webhook, `applyCourierEvent`, `dispatchRoute` |
| 2 | Initiating transaction recorded | Business rows: `order_events`, `custody_events`, `payout_state_events`, … |
| 3 | Event emitted | `event:*` step runs with an `outbox:<id>` causation |
| 4 | Worker consumption | The step is `consumed` only after the outbox row is `done`. Tests drain through `processBatch` and never call handlers directly |
| 5 | Downstream state | Instance step keys and outcome asserted |
| 6 | Persona visibility | The monitor's RLS is tested for merchant b1, customer, finance and ops |
| 7 | Financial effects | WF02/10/16/17/18 assert settlement, payout and dispute states. Ledger balances are in `50_b07_b12_operations.sql` |
| 8 | Notification intent | WF02 notification step; WF23 SMS held (no provider) |
| 9 | Audit | Requeue writes `outbox.requeued`; the RPCs audit as before |
| 10 | Terminal state | Every observable workflow reaches its terminal outcome, except WF03, which is long-running by design |
| 11 | Replay duplicate | Duplicate webhook (WF17), duplicate offline event (WF11), recurring generation run twice (WF03), duplicate `wf_signal` |
| 12 | No duplicate effect | One step run per causation. A re-run batch creates no second payout instruction |
| 13 | Interrupt a step | Dead-lettered outbox row (fixture `max_attempts=1`) |
| 14 | Deterministic recovery | `workflow_requeue` → retrying → consumed → running |
| 15 | Record evidence | `workflow-verification.json` |

## Automation boundaries that are not automated (honest gaps)

| Class | Gap |
|---|---|
| NOT_IMPLEMENTED | WF05 vehicle registry and fleet statement |
| NOT_IMPLEMENTED | WF15 courier compensation on cancellation |
| NOT_IMPLEMENTED | WF16 invoice document (statement only) |
| NOT_IMPLEMENTED | WF20 capacity release on close |
| NOT_IMPLEMENTED | WF21 outcome feedback to agents |
| NOT_IMPLEMENTED | WF22 document-expiry reminder timer |
| NOT_IMPLEMENTED / BLOCKED_EXTERNAL | WF24 backup operator (none is staffed) |
| PARTIALLY_AUTOMATED | WF20 operating-day close is an ops action with no scheduler (WF03 is timer-driven since B67) |
| PARTIALLY_AUTOMATED | WF20 day close is an ops action with no scheduled close |
| BLOCKED_EXTERNAL | WF23 provider delivery reconciliation (no SMS/email provider account) |
| MANUAL | WF14 courier-to-courier custody hand-off |
| MANUAL | WF21 execution of an approved recommendation |
| MANUAL | WF25 independent release approval |
