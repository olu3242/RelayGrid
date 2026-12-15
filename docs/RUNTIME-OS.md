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
| Timers | Each worker `tick`: `processBatch` → `expire_offers()` (B64) → `deliverPending` → heartbeat → alert evaluation |
| Idempotency | Delivery is at-least-once (L21). Handlers dedupe by business key, workflow step runs by causation id, and payout instructions by idempotency key |

## Timers that do not exist yet (documented gaps)
- Recurring order generation (WF03) and operating-day close (WF20) are operations actions. There is no cron.
- Courier document-expiry reminders (WF22) are not implemented. Dispatch already excludes couriers with expired documents.

**Environment.** Everything above is exercised against a local disposable Postgres in CI. No hosted worker is deployed (hosted deployment is deferred; BLK-001).
