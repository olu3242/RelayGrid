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

## 3. Backup operator coverage (L16 standard operating procedure)

**Status: NOT STAFFED.** No backup operator exists. Nothing in the system assumes one:
- the setting `backup_operator_user_id` is `null`;
- the queue shows a standing continuity item;
- every overdue escalation states that nobody is staffed.

R10 stays NOT_TESTED, and the controlled-pilot gate stays NO-GO on it.

**Procedure, once a person is recruited:**
1. **Identity.** HQ invites them as a platform `dispatcher` (or `admin` if dead-letter requeue is needed). They enrol MFA, which aal2 privileged actions require.
2. **Record.** Founder settings: set `backup_operator_user_id` to their user id. The continuity item clears automatically.
3. **Scope.** Overdue items are handed to them and they may act on those items. They cannot change pricing, payouts, courier compensation or readiness decisions; the database enforces these limits.
4. **Training.** Shadow two operating days, using RUNBOOKS §4 (dispatcher daily) and §6.
5. **Drill (quarterly and before the pilot).** The founder is "unavailable" for one synthetic operating day:
   - the backup works the queue;
   - success means every critical item is acknowledged within 15 minutes and none goes unhandled past its deadline;
   - record the drill as readiness evidence for R10. Only a drill with a real person counts.
6. **Handover.** Daily, the backup reads the founder briefing and the open queue. Every action they take is in the intervention history and the audit log.
7. **Hard stops** (call the founder or wait):
   - money movement beyond the authorized recovery actions;
   - any merchant or courier communication outside the templates;
   - any hosted-database change.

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
