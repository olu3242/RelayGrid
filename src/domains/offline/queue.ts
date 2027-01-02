import type { LabelStage } from "../labels/label";

/**
 * B25 offline-first courier queue (pure logic; the browser stores the queue in IndexedDB).
 * Every courier action is an event with a client_event_id generated on the device at capture time, so replays are
 * idempotent end to end (custody events are unique per courier+client_event_id in the DB; transitions are no-ops when
 * the order is already in the target state). Events older than the 72 h offline window are never sent: the server
 * would refuse them, so they surface as SYNC_FAILED for operations to resolve.
 */
export const OFFLINE_WINDOW_MS = 72 * 3600 * 1000;
export const SYNC_STATES = ["ONLINE", "OFFLINE", "SYNC_PENDING", "SYNCING", "SYNC_FAILED", "CONFLICT", "SYNCED"] as const;
export type SyncState = (typeof SYNC_STATES)[number];
export type ItemState = "SYNC_PENDING" | "SYNCING" | "SYNC_FAILED" | "CONFLICT" | "SYNCED";

export type CourierEvent =
  | { type: "transition"; orderId: string; from: string; to: string; reason?: string }
  | { type: "custody"; orderId: string; kind: "pickup_scan" | "pickup_photo" | "delivery_photo" | "failed_attempt_photo" | "return_handoff" | "label_problem"; barcode?: string; stage?: LabelStage;
      photo?: { base64: string; contentType: string; sha256: string }; lat?: number; lng?: number }
  | { type: "label_scan"; orderId: string; label: string; stage: LabelStage };

export interface QueueItem { clientEventId: string; capturedAt: string; event: CourierEvent; state: ItemState; attempts: number; nextAttemptAt: number; message?: string }
export type ServerResult = { clientEventId: string; status: "applied" | "duplicate" | "conflict" | "rejected" | "retry"; message?: string };

export const newClientEventId = (uuid: string) => `off-${uuid}`;

export function enqueue(queue: QueueItem[], event: CourierEvent, uuid: string, now: number): QueueItem[] {
  return [...queue, { clientEventId: newClientEventId(uuid), capturedAt: new Date(now).toISOString(), event, state: "SYNC_PENDING", attempts: 0, nextAttemptAt: now }];
}

export const backoffMs = (attempts: number) => Math.min(5 * 60_000, 2_000 * 2 ** Math.max(0, attempts - 1));

/** Items to send now, in capture order. Expired items are failed locally (never sent). Sending stops at the first item
 *  of an order that is blocked (failed/conflict) so later actions for that order are not applied out of sequence. */
export function due(queue: QueueItem[], now: number): { send: QueueItem[]; queue: QueueItem[] } {
  const blocked = new Set<string>();
  const next = queue.map((i) => {
    if (i.state === "SYNC_PENDING" && now - Date.parse(i.capturedAt) > OFFLINE_WINDOW_MS)
      return { ...i, state: "SYNC_FAILED" as const, message: "captured more than 72 h ago; outside the offline window — contact operations" };
    return i;
  });
  const send: QueueItem[] = [];
  for (const i of next) {
    if (i.event.type === "label_scan" && i.state === "SYNC_FAILED") continue;      // a refused scan changed nothing, so it holds nothing up
    if (i.state === "SYNC_FAILED" || i.state === "CONFLICT") { blocked.add(i.event.orderId); continue; }
    if (i.state !== "SYNC_PENDING") continue;
    if (blocked.has(i.event.orderId)) continue;
    if (i.nextAttemptAt > now) { blocked.add(i.event.orderId); continue; }
    send.push(i);
  }
  return { send, queue: next };
}

/** What one request carries: the oldest due items, limited by count and body size, always at least one. The rest stay due. */
export function nextBatch(send: QueueItem[], maxBytes: number, maxItems = 25): QueueItem[] {
  const out: QueueItem[] = [];
  let bytes = 0;
  for (const i of send.slice(0, maxItems)) {
    bytes += JSON.stringify(i.event).length + 200;                         // photos are base64, so characters are bytes; 200 = envelope
    if (out.length && bytes > maxBytes) break;
    out.push(i);
  }
  return out;
}

export function applyResults(queue: QueueItem[], results: ServerResult[], now: number): QueueItem[] {
  const by = new Map(results.map((r) => [r.clientEventId, r]));
  return queue.map((i) => {
    const r = by.get(i.clientEventId);
    if (!r) return i;
    switch (r.status) {
      case "applied": case "duplicate": return { ...i, state: "SYNCED", message: r.status === "duplicate" ? "already recorded" : undefined };
      case "conflict": return { ...i, state: "CONFLICT", message: r.message };
      case "rejected": return { ...i, state: "SYNC_FAILED", message: r.message };
      case "retry": return { ...i, state: "SYNC_PENDING", attempts: i.attempts + 1, nextAttemptAt: now + backoffMs(i.attempts + 1), message: r.message };
    }
  });
}

/** Connectivity came back (or the courier pressed "Sync now"): pending items are due immediately, skipping backoff. */
export const retryNow = (queue: QueueItem[], now: number): QueueItem[] =>
  queue.map((i) => (i.state === "SYNC_PENDING" && i.nextAttemptAt > now ? { ...i, nextAttemptAt: now } : i));

/** A transport failure (offline mid-sync, 5xx): everything that was in flight goes back to pending with backoff. */
export function transportFailed(queue: QueueItem[], ids: string[], now: number, message: string): QueueItem[] {
  const s = new Set(ids);
  return queue.map((i) => (s.has(i.clientEventId) ? { ...i, state: "SYNC_PENDING", attempts: i.attempts + 1, nextAttemptAt: now + backoffMs(i.attempts + 1), message } : i));
}

export function aggregateState(online: boolean, queue: QueueItem[], syncing: boolean): SyncState {
  if (!online) return "OFFLINE";
  if (syncing) return "SYNCING";
  if (queue.some((i) => i.state === "CONFLICT")) return "CONFLICT";
  if (queue.some((i) => i.state === "SYNC_FAILED")) return "SYNC_FAILED";
  if (queue.some((i) => i.state === "SYNC_PENDING" || i.state === "SYNCING")) return "SYNC_PENDING";
  if (queue.some((i) => i.state === "SYNCED")) return "SYNCED";
  return "ONLINE";
}

/** Synced items are kept briefly for the courier's confirmation, then pruned, as is a refused scan; other failed/conflict items stay until resolved. */
export const prune = (queue: QueueItem[], now: number, keepMs = 10 * 60_000) =>
  queue.filter((i) => (i.state !== "SYNCED" && !(i.state === "SYNC_FAILED" && i.event.type === "label_scan")) || now - Date.parse(i.capturedAt) < keepMs);
