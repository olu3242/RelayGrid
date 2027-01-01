# Runtime reliability (B78)

Scope: the outbox worker (`src/server/worker.ts`) and the scheduler on its tick. Evidence: local disposable databases only (VERIFIED_LOCAL); nothing here is hosted or staging verification.

## Fencing model (L21)
1. `outbox_claim(limit, worker)` leases each row to the worker and increments `lease_epoch`.
2. Per event, one transaction: `outbox_fence(id, epoch, worker)` locks the row and checks status, epoch and owner. It sets `app.source_event = outbox:<id>`. Then the handler runs, then `outbox_complete(id, epoch, worker)`, which raises `40001` if the lease was lost.
3. On error the transaction rolls back and `outbox_fail(id, epoch, worker, error)` records the failure with backoff (`2^attempts × 5 s`, ≤ 1 h). A stale failure is ignored.
4. `outbox_reclaim_stale()` returns expired leases to the queue but **skips rows locked by a live handler transaction**. The lock is the heartbeat; a dead worker's connection releases it.
5. Every lease expiry, fenced attempt, release, dead letter and requeue is written to `app_private.runtime_recovery_log`.

## Requirement matrix

| Requirement | State | Evidence |
|---|---|---|
| Durable job creation | IMPLEMENTED | Outbox rows are inserted in the business transaction (`emit`) |
| Worker leases and heartbeat renewal | IMPLEMENTED | Lease epoch + row lock while running; worker heartbeats (B49/B68) |
| Ownership and lease expiration | IMPLEMENTED | `claimed_by`, `claimed_at`, `outbox_lease_seconds` (300) |
| Safe execution fencing | IMPLEMENTED | `99_b78_runtime_fencing.sql`; `wave-h-runtime.test.ts` (stale worker fenced) |
| Idempotent side effects | IMPLEMENTED | Transactional consumption; notification dedupe keys; agent-run `source_event` unique index |
| Retry and exponential backoff | IMPLEMENTED | `outbox_fail`; scheduler `2^n` minutes ≤ 60 (B77) |
| Dead-letter handling | IMPLEMENTED | Dead → workflow failed → `workflow_requeue` / `requeue_dead_letter` (owner/admin, aal2, audited) |
| Scheduler recovery | IMPLEMENTED | `run_scheduled_day_close` catch-up and retries (B77); recurring generation per date (B67) |
| Interrupted execution | IMPLEMENTED | Worker connection killed mid-handler: nothing commits, the retry produces one effect (`wave-h-runtime`); DB interruption (B68) |
| Duplicate event delivery | IMPLEMENTED | Redelivering all 14 completed events of a delivered order changes no notification, exception, agent-run or workflow-step count |
| Long-running workflow continuation | IMPLEMENTED | Handler held past the 300 s lease is not reclaimed and completes once; WF03 stays open by design |

## Duplicate-effect matrix

| Effect | Protection | Evidence |
|---|---|---|
| Orders | Idempotency key; recurring generation one per schedule and date | `wave-e-concurrency` (8 submissions → 1 order); `40_b05_b06` |
| Offers | Offers come from `dispatchRoute` (RPC), not from event redelivery; RELAY records a proposal only | `wave-h-runtime` redelivery (agent runs unchanged) |
| Assignments | Row lock on accept; one assignment, one reservation | `wave-e-concurrency` (two couriers, same instant) |
| Notifications | `dedupe_key = outbox:<id>:<channel>` | `wave-h-runtime` redelivery |
| Financial postings | `settle_order` posts once per order | `wave-e-concurrency` (4 settlements → one posting, ledger balances) |
| Agent proposals | `agent_runs (agent_code, source_event)` unique | `99_b78`, `wave-h-runtime` |
| Settlement | `run_settlement_batch` idempotent per period; one payout instruction | `50_b07_b12_operations.sql`, `99_b70_payout_queue.sql` |
| Merchant invoices | IMPLEMENTED | Issued from Finance with a document the merchant can open (B80, `workspace-controls.spec.ts`) |
| Scheduled work | Advisory lock + idempotent close; concurrent ticks close a day once | `wave-h-workflow-os` (B77) |

## Observability
`public.runtime_status()` (platform owner, admin, dispatcher and finance) returns:
- queue depth by status and by topic, and the oldest pending age;
- in-flight leases (owner, epoch, lease age, expired);
- retrying events with next attempt, last error and next action;
- the dead-letter count with owner and next action;
- failed scheduled jobs;
- the last 30 recovery entries.

`/app/health` renders it in the *Runtime (B78)* card. Dead letters keep their requeue action on the same page; failed scheduled closes are interventions (B77).

## Not covered
- External effects inside a handler (a live model call) are not transactional. Live inference is off by default (inference budget reservation rolls back with the transaction; the provider charge would not).
- Hosted worker runtime, multiple hosts and clock skew between hosts: unverified (BLK-001).
