import { describe, expect, it } from "vitest";
import { MAX_PHOTO_BYTES, MAX_SYNC_BYTES } from "@/domains/evidence/photo";
import { aggregateState, applyResults, backoffMs, due, enqueue, nextBatch, OFFLINE_WINDOW_MS, prune, retryNow, transportFailed, type QueueItem } from "@/domains/offline/queue";

const T0 = Date.UTC(2026, 11, 15, 15);
const A = "30000000-0000-0000-0000-00000000000a", B = "30000000-0000-0000-0000-00000000000b";
const build = () => {
  let q: QueueItem[] = [];
  q = enqueue(q, { type: "transition", orderId: A, from: "assigned", to: "arrived_pickup" }, "u1", T0);
  q = enqueue(q, { type: "custody", orderId: A, kind: "pickup_scan", barcode: "X1" }, "u2", T0 + 1000);
  q = enqueue(q, { type: "transition", orderId: B, from: "in_transit", to: "arrived_dropoff" }, "u3", T0 + 2000);
  return q;
};

describe("B25 offline queue", () => {
  it("splits queued photos across requests so each fits the host's body limit, in capture order", () => {
    const photo = "A".repeat(Math.ceil(MAX_PHOTO_BYTES / 3) * 4);
    let q = build();
    for (const u of ["p1", "p2"]) q = enqueue(q, { type: "custody", orderId: B, kind: "delivery_photo", photo: { base64: photo, contentType: "image/jpeg", sha256: "0".repeat(64) } }, u, T0 + 3000);
    const batches: string[][] = [];
    for (let left = due(q, T0 + 5000).send; left.length; left = left.slice(batches.at(-1)!.length)) {
      const b = nextBatch(left, MAX_SYNC_BYTES);
      batches.push(b.map((i) => i.clientEventId));
      expect(JSON.stringify({ events: b.map((i) => ({ clientEventId: i.clientEventId, capturedAt: i.capturedAt, ...i.event })) }).length).toBeLessThan(4_500_000);
    }
    expect(batches).toEqual([["off-u1", "off-u2", "off-u3", "off-p1"], ["off-p2"]]);
    expect(nextBatch(due(q, T0 + 5000).send.slice(3), 1).length).toBe(1);   // never stuck on an item larger than the limit
    expect(nextBatch(due(q, T0 + 5000).send, MAX_SYNC_BYTES, 2).length).toBe(2);
  });
  it("assigns device ids and capture times, sends in capture order", () => {
    const q = build();
    expect(q.map((i) => i.clientEventId)).toEqual(["off-u1", "off-u2", "off-u3"]);
    expect(due(q, T0 + 5000).send.map((i) => i.clientEventId)).toEqual(["off-u1", "off-u2", "off-u3"]);
  });
  it("applied and duplicate both settle as SYNCED; conflicts and rejections are kept and visible", () => {
    const q = applyResults(build(), [{ clientEventId: "off-u1", status: "applied" }, { clientEventId: "off-u2", status: "duplicate" },
      { clientEventId: "off-u3", status: "conflict", message: "order is now cancelled" }], T0);
    expect(q.map((i) => i.state)).toEqual(["SYNCED", "SYNCED", "CONFLICT"]);
    expect(aggregateState(true, q, false)).toBe("CONFLICT");
  });
  it("a blocked order holds back its later steps but not other orders", () => {
    let q = build();
    q = applyResults(q, [{ clientEventId: "off-u1", status: "rejected", message: "not assigned" }], T0);
    expect(due(q, T0 + 5000).send.map((i) => i.clientEventId)).toEqual(["off-u3"]);
  });
  it("transport failure retries with backoff; nothing is lost", () => {
    const q = transportFailed(build(), ["off-u1", "off-u2", "off-u3"], T0, "network error");
    expect(q.every((i) => i.state === "SYNC_PENDING" && i.attempts === 1)).toBe(true);
    expect(due(q, T0 + 1000).send).toHaveLength(0);
    expect(due(q, T0 + backoffMs(1)).send).toHaveLength(3);
    expect(backoffMs(20)).toBe(5 * 60_000);
  });
  it("events older than the 72 h window fail locally and are never sent", () => {
    const { send, queue } = due(build(), T0 + OFFLINE_WINDOW_MS + 3000);
    expect(send).toHaveLength(0);
    expect(queue.every((i) => i.state === "SYNC_FAILED" && /72 h/.test(i.message ?? ""))).toBe(true);
  });
  it("aggregate state covers all seven states", () => {
    const q = build();
    expect(aggregateState(false, q, false)).toBe("OFFLINE");
    expect(aggregateState(true, q, true)).toBe("SYNCING");
    expect(aggregateState(true, q, false)).toBe("SYNC_PENDING");
    expect(aggregateState(true, applyResults(q, [{ clientEventId: "off-u1", status: "rejected" }], T0), false)).toBe("SYNC_FAILED");
    const synced = applyResults(q, q.map((i) => ({ clientEventId: i.clientEventId, status: "applied" as const })), T0);
    expect(aggregateState(true, synced, false)).toBe("SYNCED");
    expect(aggregateState(true, prune(synced, T0 + 3600e3), false)).toBe("ONLINE");
  });
  it("reconnect makes backed-off items due immediately without touching conflicts", () => {
    let q = enqueue([], { type: "transition", orderId: "o9", from: "assigned", to: "arrived_pickup" }, "z", T0);
    q = transportFailed(q, [q[0]!.clientEventId], T0, "offline");
    expect(due(q, T0 + 1).send).toHaveLength(0);
    expect(due(retryNow(q, T0 + 1), T0 + 1).send).toHaveLength(1);
  });
});
