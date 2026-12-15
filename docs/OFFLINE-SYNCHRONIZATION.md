# Offline synchronization (B25, D-025)

## Client
- **Storage.** IndexedDB database `relaygrid-courier` holds a queue of courier events, each with a client event id. The `public/sw.js` service worker (`rg-courier-v1`) caches the courier shell.
- **Sync states:** ONLINE, OFFLINE, SYNC_PENDING, SYNCING, SYNC_FAILED, CONFLICT, SYNCED. The courier sees an aggregate state plus a per-order "on device · not yet confirmed" marker.
- **Retry.** Exponential backoff. Reconnecting or pressing "Sync now" retries immediately (`retryNow`).
- **Sign-out.** If anything is pending, conflicted or failed, the courier is warned first. Sign-out then deletes the IndexedDB database and the caches, disables and unregisters the service worker, and only then submits.

## Server (`apply_offline_transition`)
1. **Validate.** Requires a courier session. The client event id must match `^[A-Za-z0-9_-]{8,100}$`.
2. **Deduplicate.** An existing receipt returns `duplicate` (exactly-once).
3. **Window.** Events captured more than 72 h ago are refused.
4. **Scope.** If the caller no longer holds courier/ops scope on the order:
   - If they once held it (receipt, custody event or reassignment audit), the result is `conflict:reassigned`. No status is revealed.
   - Otherwise the result is "order not found".
5. **State.** If the order's status no longer matches the event's from-state, the result is `conflict:<status>`.
6. **Apply.** Otherwise the server applies the transition through `transition_order` and writes the receipt.

## Evidence
- unit `offline-queue` (7);
- SQL `95_wave_d_offline`;
- integration `wave-d-offline`;
- real-browser E2E G27/G28 (Chromium, offline mode, reload, reconnect).
