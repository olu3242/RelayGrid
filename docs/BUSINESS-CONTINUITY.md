# Business continuity (B68)

**Scope.** This document describes what keeps RelayGrid operating when a component or a person fails. Every result in it was measured on a **disposable local database with synthetic data**, and none of it is hosted capacity or hosted recovery evidence.

- **R07** (hosted recovery), **R10** (staffed backup operator) and **R11** (deployed worker with alerting) remain open.
- **No business-continuity certification is claimed.**

## 1. Intervention queue

Everything that needs a person becomes exactly one intervention per (source, entity) in `public.interventions`. Each intervention carries:
- severity;
- business impact;
- the affected entity;
- the owner role and any assignee;
- a recommended response;
- a resolution deadline;
- the authorized recovery action and the roles allowed to take it;
- an append-only history (`intervention_events`, plus `audit_events` for human actions).

**Detection never depends on the worker alone.** `refresh_interventions()` runs on every evaluating worker tick, and also every time a staff member opens `/app/hq`. A worker that has stopped therefore still appears, as a critical item, the first time anyone opens the page.

| Source | Severity | Owner | Recovery action | Deadline |
|---|---|---|---|---|
| Worker heartbeat stale or missing | critical | admin | restart the worker (§4 `worker-restart`) | 15 min |
| Outbox backlog beyond threshold | high | admin | `outbox-backlog` | 30 min |
| Dead-lettered event (per event) | high | admin | `requeue_dead_letter` (owner/admin, aal2, reason) | 4 h |
| Retrying events (per topic, ≥ 3 attempts) | medium | admin | `outbox-retries` | 2 h |
| Provider callback parked/rejected/mismatch, stale intent, open dispute, pending payout (B66) | high/medium | finance | `resolve_provider_event` · `reconcile_payment_intent` · `resolve_dispute` | 24 h |
| Delivered order not settled after 24 h | medium | finance | `settle_order` | 24 h |
| Payout FAILED / HELD > 72 h | high/medium | finance | re-instruct / `release_payout_hold` | 24 h |
| Exception sev1/sev2 or overdue | critical/high/medium | dispatcher | `resolve_exception` | the exception's own due time |
| Workflow instance stuck past its SLA | medium | dispatcher | `WORKFLOW-OS` stuck procedure | 4 h |
| Offline sync conflict (now recorded server-side) | medium | dispatcher | `review_sync_conflicts` | 2 h |
| Route deferred/rejected by the economic gate | low | owner | consolidate or review price; never lower courier pay | 24 h |
| Active route with no routing estimate | medium | dispatcher | `ROUTING-ENGINE` outage procedure | 1 h |
| Evidence object missing | critical | admin | `evidence-restore` | 4 h |
| Notification failures (24 h) | low | dispatcher | `notifications` | 24 h |
| Inference spend ≥ 80% of budget | medium | owner | founder decision only | 24 h |
| Monthly cost above `operating_cost_alert_cents` (0 = not set) | medium | owner | review the cost registry | 24 h |
| No backup operator recorded | low | owner | §3 below | 7 days |

**Rules:**
- **Clearing.** When the condition clears, the item closes automatically, and its history records `auto_resolved`. If a person resolves an item while the condition still holds, the next refresh opens a new item, so there is never a fake resolution.
- **Escalation.** An item still open or acknowledged past its deadline escalates once and emits `intervention.escalated`.
  - If a backup operator is recorded, the item is handed to them.
  - If not, the escalation says so plainly: *"no backup operator is staffed; founder action required"*.
- **Push events.** Only critical and high items emit `intervention.opened`. Lower severities live in the queue and its history.
- **Authorization.** Only holders of the item's recovery roles, owners/admins, or the assignee can acknowledge or resolve an item. Assignment is limited to holders of a recovery role. Customers, merchants and anonymous users cannot read the queue.

## 2. Failure injection (evidence: `docs/execution/evidence/reliability-failures.json`)

| Failure | Test | Result |
|---|---|---|
| Worker interruption | `wave-g-reliability` | Detected by a staff refresh with no worker running (critical); one restart tick clears it, with history `opened → auto_resolved` |
| Worker crash mid-event | `wave-g-reliability` | Lease expires; another worker completes the event; the lost attempt is counted (attempts = 2), nothing is lost |
| Worker restart / graceful stop | `wave-e-worker-shutdown` | Unstarted claims are released with their attempt refunded; SIGTERM drains and exits 0 |
| Delayed job | `wave-g-reliability` | Not run before its time; a backlog beyond the threshold opens an item, which clears once drained |
| Duplicate worker execution | `wave-g-reliability` | 30 events across two concurrent workers: each processed exactly once |
| Database interruption | `wave-g-reliability` | The app's pooled connections are killed mid-run; the next tick recovers; the event completes. **Defect found and fixed:** a connection lost while checked out emitted an unhandled `error` that would have crashed the process (`src/server/db.ts`) |
| Routing adapter unavailable | `wave-c` G24, `routing-adapters`, `osrm-live` | Falls back to APPROXIMATE with the reason disclosed; a far snap counts as unavailable; an active UNAVAILABLE route opens an item |
| Evidence adapter unavailable | `storage-adapters`, `wave-e-retention` | Upload refused (no custody record without the object); a missing object opens a critical item |
| Model unavailable | `inference-adapter` | Timeout, refusal, invalid output or budget refusal fall back to deterministic logic with a reason |
| Founder unavailable | `99_b68_interventions` | Overdue items escalate. Without a backup they are marked unstaffed; with one recorded they are handed over, and the backup can act |
| Unprocessed settlement | `wave-g-reliability` | Delivered and unsettled after 24 h → finance item → `settle_order` clears it |
| Failed notification intent | `wave-g-reliability` | A misconfiguration fails the handler, it retries, then dead-letters → high item. A dispatcher cannot requeue it; an owner requeues it with a reason → notification captured → item clears |
| Offline sync conflict | `wave-g-reliability` | Previously returned to the device only; now recorded once, queued, and reviewed by operations |
| Provider callbacks (B66) | `wave-g-provider-callbacks` | Duplicate, out-of-order, unknown and contradictory events are recorded and queued, never lost |

## 3. Backup operator coverage and founder unavailability (WF24, B83) {#backup-operator}

**Status: NOT STAFFED.** No backup operator exists. The system now handles the founder's absence either way, and never assumes one:
- with nobody designated, the standing continuity item says *No backup operator is staffed*;
- a designated person who has never drilled shows *designated but not drilled*;
- R10 stays NOT_TESTED until a drill with a **real** person is recorded. The local drill (`wave-h-continuity`) uses the seeded synthetic dispatcher identity and proves the mechanism, not the staffing.

**Mechanism** (`20261231020000_b83_continuity.sql`):

| Step | Command | Who | Effect |
|---|---|---|---|
| Designate | `designate_backup_operator(user, responsibilities, until, reason)` | founder (owner, MFA) | Only an existing platform dispatcher/admin with MFA enrolled; at most 180 days; one active designation; audited. Mirrors `backup_operator_user_id` |
| Declare absence | `declare_founder_unavailable(until, reason, drill)` | founder | At most 14 days. Snapshots pending work (interventions, waiting workflows, support, exceptions, unrouted orders, open offers, payouts awaiting approval) |
| Notify | (automatic) | system | In-app notification intent to the backup (captured; nothing external) |
| Checklist | `complete_handover_item` × 4 | backup | Read briefing · review pending work · confirm hard stops · confirm founder escalation path |
| Acknowledge | `acknowledge_handover` | backup (MFA) | Within `continuity_ack_minutes` (60). Grants time-limited delegations ending with the absence. Open, non-finance items the backup's role can act on are assigned to them |
| Unstaffed | (automatic) | system | No designation, an acknowledgement deadline missed, or the designation revoked: **new on-demand intake is paused** (recurring commitments, returns and operations-entered orders continue). A critical continuity intervention opens |
| Expiry | `continuity_sweep` (worker tick) | system | At the window's end delegations expire and assignments return to the founder. Expiry never reopens intake by itself |
| Restore | `restore_founder_operations(id, note)` | founder | Ends delegations, reopens intake, and records a summary (backup's audited actions, items opened/resolved, pending work before and after). A completed drill is stamped on the designation |

**Delegations never widen permissions.** A delegation routes ownership; the backup can only do what their own platform role already allows. The single founder control a delegated backup may use is `intake_control` (pause or reopen new intake). The database enforces these hard stops:
- money movement, payouts and refunds beyond authorized recovery actions;
- pricing and courier pay;
- permissions and designations;
- readiness decisions;
- any communication outside the templates, and any hosted-database change.

**Procedure, once a person is recruited:**
1. **Identity.** HQ invites them as a platform `dispatcher` (or `admin` if dead-letter requeue is needed). They enrol MFA.
2. **Designate.** On `/app/hq`, *Business continuity*: designate them, choose their responsibilities and set the validity.
3. **Training.** Shadow two operating days, using RUNBOOKS §4 (dispatcher daily) and §6.
4. **Drill (quarterly and before the pilot).** Declare a short *drill* absence. The backup completes the checklist on `/app/ops` and acknowledges, then works the queue. Restore with a note.
   - Success: acknowledgement within the window, and every critical item acknowledged within 15 minutes, with none unhandled past its deadline.
   - Record it as R10 evidence. Only a drill with a real person counts.
5. **Real absence.** The same steps. If the backup does not acknowledge in time, intake pauses automatically and the queue says so.

## 4. Recovery actions marked `manual:`

| Action | Where |
|---|---|
| `worker-restart` | RUNBOOKS §6.1/§6.2. Restart `npm run worker`, confirm a heartbeat on `/app/health`, and confirm the outbox drains |
| `outbox-backlog` | RUNBOOKS §6.1. Check heartbeat age and throughput; run a second worker (claims are lease-safe, duplicates are excluded) |
| `outbox-retries` | Read `last_error` in `/app/health` dead letters/retries; fix the handler or the data; never edit the event |
| `evidence-restore` | RUNBOOKS §6.6/§6.9. Restore from the evidence archive; if the object is lost, record the loss on the order |
| `notifications` | RUNBOOKS §6 (capture mode: nothing leaves the system); inform recipients manually if needed |
| `WORKFLOW-OS#stuck` | `/app/workflows`. Perform or unblock the waiting step |
| `ROUTING-ENGINE#outage` | ROUTING-ENGINE.md. The approximate estimate is used meanwhile; replan once the engine is back |
| `COURIER-ECONOMICS#gate` | COURIER-ECONOMICS.md. Consolidate or reprice; courier minimums are never lowered |
| `AGENT-GOVERNANCE#budget`, `FOUNDER-ECONOMICS#costs` | Founder decision only |

## 5. Backup and restoration drill (evidence: `docs/execution/evidence/backup-drill-latest.json`)

`scripts/backup-drill.sh` runs entirely locally:
1. It seeds a source cluster with:
   - a delivery with photo evidence;
   - settlement;
   - a simulated payment authorized and captured through the provider-event path;
   - a booked order with a running workflow;
   - the intervention queue.
2. It backs up the database with `pg_dumpall --globals-only`, `pg_dump -Fc` and an evidence archive.
3. It restores into a **second, freshly initialised** cluster and validates the copy.

| Check | Result (latest run) |
|---|---|
| Row counts (86 tables) | identical |
| Ledger balance | 3 entries, every entry balanced, identical totals |
| Evidence references | every referenced object present with its recorded SHA-256 |
| Audit continuity | same counts, same last event, append-only guards intact |
| Migration consistency | identical function definitions (hash), policies, relations, RLS flags and triggers |
| Active workflows / pending jobs | identical by definition and status / by topic, status and attempts |
| Role assignments | identical platform roles |
| Intervention history | identical items and events |
| Restored copy operational | trial balance 0 and an intervention refresh succeeds **on the restored copy** |
| Recovery duration | about 3.0 s (backup 0.2 s, restore 1.5 s, validate 1.3 s) for a dump of about 0.9 MB |

This proves the procedure and its validation on a small synthetic database. It says nothing about hosted point-in-time recovery or large-volume restore times (R07).

## 6. Local load and soak (evidence: `docs/execution/evidence/load-local.json`)

`scripts/with-db.sh npx tsx scripts/load/load-test.ts` drives the same RPCs and services the app uses.
- **Environment:** 4 vCPU (Xeon, 2.1 GHz), 15.7 GB RAM, with the app and PostgreSQL on the same host.
- **LOCAL MEASUREMENT — not hosted capacity.**
- p95 is reported only where n ≥ 20, and p99 only where n ≥ 100.

| Measure | n | p50 | p95 | p99 |
|---|---|---|---|---|
| Concurrent bookings (20 in flight) | 200 | 23 ms | 79 ms | 94 ms (≈ 670 bookings/s) |
| Planning run | 8 | 11 ms | insufficient sample | insufficient sample |
| Dispatch (economics + offers) | 8 | 15 ms | insufficient sample | insufficient sample |
| Offer acceptance under contention (2 couriers, same instant) | 8 routes | 11 ms | insufficient sample | insufficient sample |
| Order transition (workflow, outbox and audit triggers included) | 120 | 3.6 ms | 5.8 ms | 6.5 ms |
| Settlement (`settle_order`) | 24 | 4.1 ms | 7.7 ms | insufficient sample |
| Queue: 2,000 events, 2 workers, batch of 50 | 40 batches | 47 ms | 58 ms | insufficient sample (≈ 2,000 events/s, 0 not exactly once) |
| Dashboard: `ops_health` / queue / refresh / trial balance / statement / export | 100 each | 1.2–5.6 ms | 2–8 ms | 2.4–11 ms |

- **Contention:** all 8 contended routes had exactly one winner.
- **Soak (60 s):**
  - Load: 100 events/s plus 1 booking/s, with the consumer following the real worker loop.
  - The backlog stayed at 0 in every 10 s window, with no drift.
  - Event end-to-end p50 was about 100 ms, p95 about 180–250 ms and p99 about 200–310 ms.
  - Ticks ran at a p50 of about 10 ms; booking p50 was about 5 ms.
  - The queue drained 1.0 s after production stopped, with 0 events lost and 0 errors.

**Limits of these numbers:**
- There is no network latency, no connection pooler, no RLS-heavy tenant volume and no hosted Postgres.
- One worker processes at most 20 events per tick. The sustained single-worker ceiling therefore depends on tick cost, about 25–40 ms when busy.
- Hosted capacity must be measured again in the hosted environment (R11).

## 7. Retention sweep

The B36 sweep remains as it was (`99_b36_retention`, `99_b46_retention_status`, `wave-e-retention`; disposable synthetic records only):
- off by default;
- at most one real sweep per day;
- legal holds respected;
- a failed delete leaves the record active;
- every purge is logged, and purged evidence is never served.

The R24 publication gate is unchanged. Deletion was never activated against hosted or real customer records.

## 8. B83 resilience verification (local; 2026-12-16)

Each row names the test that exercises the failure and its latest result. All runs are local, on disposable synthetic data; none is hosted evidence.

| Concern | Evidence | Latest result |
|---|---|---|
| Worker restart | `wave-e-worker-shutdown`, `wave-g-reliability` | pass (integration 169/169 at e305178; B83 run below) |
| Service (database) interruption | `wave-g-reliability` (pooled connections killed mid-run) | pass: next tick recovers, the event completes |
| Provider outage | `wave-c` routing fallback, `wave-g-provider-callbacks`, WF23 hold/fallback, B80 reconciliation dead-letter | pass: approximate fallback with reason; callbacks queued, never lost |
| Lost connectivity | `wave-d-offline.spec` (E2E), offline sync conflict in `wave-g-reliability` | pass: queued offline, replayed once, conflicts reviewed |
| Queue recovery | lease expiry and duplicate-worker tests, dead-letter requeue with reason | pass: 0 events processed other than exactly once |
| Storage reconciliation | missing-object intervention (`wave-e-retention`), drill `evidence_references`, B81 erasure | pass: every reference verified against its SHA-256 |
| Backup restoration | `scripts/backup-drill.sh` (G48) | pass: 106 tables, 769 rows identical; recovery 2.8 s (backup 0.17 s, restore 1.3 s, validate 1.3 s), dump 1.3 MB |
| Audit continuity | drill `audit_continuity` | pass: same counts, same last event, append-only guards intact |
| Ledger integrity | drill `ledger_balance`, trial balance on the restored copy | pass: 3 entries, 0 unbalanced, identical totals |
| Retention sweep (disposable data) | `99_b36_retention`, `99_b46_retention_status`, `wave-e-retention` | pass: off by default; holds respected |
| Founder unavailability | `99_b83_continuity` (63 assertions), `wave-h-continuity` | pass: drill with a **synthetic** identity; no one staffed |

**Load and soak (`load-local.json`, LOCAL MEASUREMENT — not hosted capacity).** 4 vCPU Xeon at 2.3 GHz, 15.7 GB RAM; app and PostgreSQL on one host. p95 is shown only for n ≥ 20 and p99 only for n ≥ 100.

| Measure | n | p50 | p95 | p99 | Throughput |
|---|---|---|---|---|---|
| Concurrent bookings (20 in flight) | 200 | 21 ms | 72 ms | 82 ms | ≈ 735 bookings/s |
| Order transition (triggers included) | 120 | 2.6 ms | 5.6 ms | 6.5 ms | |
| Settlement | 24 | 3.4 ms | 8.3 ms | n < 100 | |
| Queue: 2,000 events, 2 workers, batch 50 | 40 | 30 ms | 42 ms | n < 100 | ≈ 2,970 events/s, 0 not exactly once |
| Offer acceptance under contention | 8 routes | 6.8 ms | n < 20 | n < 20 | 8 of 8 with exactly one winner |
| Dashboards (ops health, queue, refresh, trial balance, statement, export) | 100 each | 0.8–5.2 ms | 1.0–5.6 ms | 1.4–10.2 ms | |
| Soak 60 s (100 events/s plus 1 booking/s), event end to end | 1,000 per 10 s window | 71–93 ms | 135–160 ms | 153–202 ms | backlog ≤ 1 per window, 0 errors, drained 1.0 s after stop |

**Classified separately (not claimed):**
- **Manual accessibility review:** NOT_TESTED. Automated axe checks run for every persona at every viewport, but a human screen-reader pass has not been done.
- **Hosted load and soak:** BLOCKED (BLK-001, R11). No hosted environment exists.
- **Real backup operator drill:** NOT_TESTED (R10).
