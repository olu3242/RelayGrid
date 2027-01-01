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
| WF05 | Fleet onboarding | completed | assigned | 6 | seeded fleet org + owner + driver → route assigned to the fleet driver → (v2, B80) settlement batch instructs the fleet payout (`statement` step) |
| WF06 | Route creation | completed | approved | 2 | planTerritory → revalidate_route_economics |
| WF07 | Dispatch | completed | assigned | 4 | dispatchRoute → accept_offer |
| WF08 | Offer rejection | completed | reassigned | 3 | reject_offer → worker RELAY → accept_offer |
| WF09 | Pickup and custody | completed | in_transit | 4 | transition_order + record_custody_event (courier) |
| WF10 | Delivery completion | completed | eligible | 4 | transition_order + delivery photo → `delivery.settlement_eligible` consumed (v2, B77: settlement is WF16, not a WF10 step) |
| WF11 | Offline delivery | completed | synchronized | 1 | POST /api/courier/sync → applyCourierEvent → apply_offline_transition — first result applied |
| WF12 | Failed delivery | completed | returning | 4 | report_delivery_failure → recover_failed_order(return) |
| WF13 | Return to merchant | completed | billed | 5 | return_required → custody return_handoff → returned → assess_return → bill_return_assessment |
| WF14 | Courier interruption | completed | recovered | 4 | courier_release_route → dispatchRoute → accept_offer — courier-to-courier custody hand-off is MANUAL (not modelled) |
| WF15 | Order cancellation | completed | cancelled | 1 | transition_order(cancelled) → courier compensation by policy (B74) |
| WF16 | Merchant billing | completed | charged | 3 | delivery → `eligible` (passive event) → settle_order (revenue + receivable) → (v3, B80) issue_merchant_invoice records `invoice` on each invoiced order |
| WF17 | Courier settlement | completed | reconciled | 8 | run_settlement_batch → (screening) → release_payout_hold → approve_payout → payments webhook (simulated) → reconcile_settlement_batch |
| WF18 | Refund and dispute | completed | adjudicated | 3 | payments webhook (simulated dispute) → open dispute case → resolve_dispute |
| WF19 | Exception escalation | completed | resolved | 5 | open_exception → worker CLARA → acknowledge_exception → resolve_exception |
| WF20 | Founder daily close | completed | briefed | 3 | close_operating_day (scheduled by the worker tick, or manual) → `capacity.released` consumed → worker SAGE |
| WF21 | Agent governance | completed | approved | 4 | business event → worker agent run → review_agent_run → (a person runs the governed command) → record_agent_outcome (B79 `outcome_feedback`, ASSISTED). v3 (B105): dispatch and planning suggestions are carried out on a press (`authorized_command`, ASSISTED); everything else stays MANUAL |
| WF22 | Document expiration | completed | reinstated | 2 | v2 (B82): worker `document_expiry_sweep` → 30/14/7/1-day reminders captured in-app + email intent (never sent) → eligibility review at ≤ 7 days (ASSISTED, `courier_documents` intervention) → automatic restriction at expiry → verified renewal (human) closes as `renewed` or `reinstated`. Evidence: `merchant-growth.json` |
| WF23 | Provider failure | completed | held_unsafe | 1 | captureFromTemplate(sms) → worker deliverPending — no provider account: reconciliation BLOCKED_EXTERNAL |
| WF24 | Business continuity | completed | restored | 2 | v2 (B83): declare_founder_unavailable → captured backup notification → checklist (pending review) → acknowledge_handover (delegations) or unstaffed intake restriction → continuity_sweep expiry → restore_founder_operations. Drilled locally with a synthetic identity; **no backup operator is staffed** (L16/L25). Evidence: `continuity-handover.json` |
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

## B77 capability matrix (Workflow OS hardening)

This extends the B65 engine; it is not a second runtime. All evidence is from local disposable databases (VERIFIED_LOCAL).

| Capability | State | How it works | Evidence |
|---|---|---|---|
| Versioning | IMPLEMENTED | `app_private.wf_redefine(code, …, reason)` publishes version N+1 and retires N. Open instances whose current step still exists move to the new version; others finish on their own steps. Audited as `workflow.redefined` | `99_b77_workflow_os.sql` (WF10, WF16, WF20 at v2; one active version per code) |
| Instances and history | IMPLEMENTED (B65) | `workflow_instances` and `workflow_step_runs`, one run per causation | `99_b65_workflow_os.sql` |
| Events and timers | IMPLEMENTED | Outbox-backed event steps. Timers on the worker tick: WF03 recurring generation (B67), WF20 scheduled close (B77) | `wave-h-workflow-os.test.ts` |
| Conditional and parallel steps | PARTIAL | Passive steps record parallel branches without moving the cursor (WF16 `eligible`). No general branching DSL: conditions live in the RPCs that emit signals | WF16 evidence |
| Approvals | IMPLEMENTED | `human` steps with `waits_for`. Financial approval (approve_payout, settle_order) is unchanged and never automatic | WF17, WF16 |
| Durable waits | IMPLEMENTED | `waiting_for` survives restarts; the scheduler keeps per-day attempts in `scheduled_job_runs` | Scheduler retry tests |
| Compensation and recovery | IMPLEMENTED | Compensation steps (WF15, WF12). Dead letter → failed → `workflow_requeue`. A failed scheduled close retries with backoff `2^n` minutes (≤ 60), then goes **dead** and opens a scheduler intervention; a manual close clears it | `99_b77_workflow_os.sql` |
| Correlation and causation | IMPLEMENTED (B65) | Instance correlation id; step causation `order_events:<id>` / `outbox:<id>` | `wave-e-correlation.test.ts` |
| Monitoring | IMPLEMENTED | `workflow_monitor` and `/app/workflows`. The ops close card shows each close's source (manual / scheduled) and failed scheduled attempts | E2E pilot |
| Escalation ownership | IMPLEMENTED | `intervention_candidates()` adds **settlement** (finance-owned: a delivered order past its settlement pass plus grace) and **scheduler** (admin-owned, dispatchers can act: a dead scheduled close) to the B68 sources | `wave-h-workflow-os.test.ts` |
| Replay | IMPLEMENTED | Duplicate signals are no-ops; a concurrent or repeated scheduler tick closes each day once (advisory lock + the close's own idempotency) | Concurrent-tick integration test |

### L23: scheduled operating-day close (WF20 v2)
- Setting `day_close_schedule` = `{enabled, timezone: America/Chicago, local_time: 21:00, catch_up_days: 7, max_attempts: 5}`. It is enabled by default; the local demo seed disables it so E2E exercises the operator path.
- The worker tick calls `public.run_scheduled_day_close()` (service role only). It closes every unclosed local day from the last close + 1 (at most 7 days back) up to today once 21:00 local has passed, otherwise up to yesterday. DST days (23 h and 25 h) are handled by local dates.
- Each close is labelled `source = 'scheduled'`. `operating_day_closes` stays append-only.
- `release_day_capacity(day)` runs after the close (trigger `operating_day_closes_zz_release`). It truncates or deletes reservations of completed and cancelled routes, expires dispatch holds, counts lapsed availability windows and emits `capacity.released`, which is WF20's `capacity_release` step.

### L33: WF10 separated from settlement
- WF10 v2 ends when the `delivery.settlement_eligible` event (emitted on delivery, with proof kinds and the settlement due time) is consumed. Its 3-hour SLA now measures delivery only.
- Settlement cadence `finance_settlement_cadence` = passes at 12:00 and 18:00 America/Chicago, 120 minutes of grace. `settlement_due_at(ts)` is the first pass at or after eligibility, plus grace.
- Settlement stays a finance action (WF16 `charges` via `settle_order`); nothing settles automatically. An order still unsettled after its due time opens a finance-owned **settlement** intervention instead of a WF10 "stuck" item.

## Automation boundaries that are not automated (honest gaps)

| Class | Gap |
|---|---|
| HUMAN STAFFING (not engineering) | WF24 needs a recruited, trained backup operator; the mechanism is AUTOMATED_LOCAL / ASSISTED (B83) |
| AUTOMATED_LOCAL (not staging) | WF20 scheduled close and capacity release run on the worker tick (B77). Hosted scheduling is unverified until a hosted worker exists (BLK-001) |
| BLOCKED_EXTERNAL | WF23 provider delivery reconciliation (no SMS/email provider account) |
| MANUAL | WF14 courier-to-courier custody hand-off |
| MANUAL | WF21 execution of an approved recommendation other than dispatch and planning (B105) |
| MANUAL | WF25 independent release approval |

## B104: tracking never holds up the work {#tracking}
- **A tracking fault is queued, not thrown.** `wf_signal` catches the error, stores the signal in `app_private.workflow_signal_queue`, and the delivery carries on. Later signals of the same record wait behind it. The worker replays them in order with backoff; after 10 minutes a `workflow` / `tracking` intervention opens.
- **An open workflow finishes on the version it started with.** Only new instances use the active version. Before B104 an instance waiting on a step that a new version had dropped never finished.
- **WF21 v3 (B105):** execution of an accepted dispatch or planning suggestion is an observed step (`authorized_command`, ASSISTED).
