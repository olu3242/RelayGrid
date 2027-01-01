# Runtime OS (B65)

The runtime is the existing transactional outbox plus the worker. B65 added no queue, broker or scheduler service.

| Concern | Mechanism |
|---|---|
| Emit | `app_private.emit(topic, org, aggregate, payload, correlation)` in the same transaction as the business change, so there is no lost write between the state and the event |
| Claim | `outbox_claim(limit, worker)`: `FOR UPDATE SKIP LOCKED`, leased for `outbox_lease_seconds` (300 s). Expired leases are reclaimed (B49, D-040) |
| Complete | `outbox_complete(id)`. A topic with no handler completes as `skipped` (counted, not failed) |
| Fail and retry | `outbox_fail(id, err)`: exponential backoff `min(3600, 2^attempts × 5)` s, `last_error` kept |
| Dead letter | Status `dead` once `attempts ≥ max_attempts` (8). This is visible in System health and in the Workflow monitor (instance **failed**, owner HQ) |
| Requeue | `requeue_dead_letter(id, reason)` / `workflow_requeue(instance, reason)`: owner/admin, aal2, audited `outbox.requeued` |
| Shutdown | SIGTERM finishes the event in hand and releases the rest with the attempt refunded (`outbox_release`) |
| Correlation | The handler runs under the event's correlation id. Downstream agent runs and notifications inherit it (B39) |
| Timers | Each worker `tick` processes the queue, then runs every background job on its own: one failing job never stops the next. The generated list is in `docs/execution/AUTOMATION-INVENTORY.md` |
| Order (B103) | A batch runs in the order events happened. An event waits while an earlier one of the same record and topic is running or awaiting retry; a dead letter does not block what follows |
| Limits (B103) | Every transaction sets a statement, lock and idle limit (`LIMITS` in `src/server/db.ts`). A worker stuck for 15 minutes on anything else exits, and the host restarts it |
| Failing jobs and outages (B103) | `worker_timers` keeps the last result per worker and job; 3 failures in a row over at least a minute raise a `scheduler` intervention and the `timer_failing` alert. A silence longer than `worker_stale_seconds` is recorded when a worker returns (`worker` intervention, `worker_outage`). Both are on the Health page |
| Idempotency | B78: delivery stays at-least-once, but each claim carries a lease epoch and the handler commits with a fenced completion in one transaction (L21 resolved locally). Agent runs dedupe on the source event; handlers also dedupe by business key, step runs by causation id and payout instructions by idempotency key. Details: RUNTIME-RELIABILITY.md |

## Timers that do not exist yet (documented gaps)
- ~~Recurring order generation (WF03) and operating-day close (WF20) are operations actions.~~ WF03 runs on the tick since B67, and WF20 since B77 (`run_scheduled_day_close`, 21:00 America/Chicago).
- ~~Courier document-expiry reminders (WF22).~~ They run on the tick since B82.
- Nobody is told outside the app: alerts and interventions are only visible to someone who opens it. An outage while no worker is running is noticed by the Health page, not pushed.

**Environment.** Everything above is exercised against a local disposable Postgres in CI. No hosted worker is deployed (hosted deployment is deferred; BLK-001).
