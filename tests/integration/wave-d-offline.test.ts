import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { applyCourierEvent, type SyncEvent } from "@/server/services/courier-sync";
import { LocalFsStore } from "@/server/adapters/storage";

// G27/G28 (service level): offline replay is idempotent, keeps device capture time, refuses >72 h, reports conflicts.
const U = { ops: "00000000-0000-0000-0000-0000000000f2", alamo: "00000000-0000-0000-0000-0000000000a2", courier: "00000000-0000-0000-0000-0000000000e1" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let n = 0;
const cid = () => `off-itest-${Date.now()}-${++n}`;

async function assignedOrder(ref: string) {
  const payload = { pickup_address: `${ref} pickup`, pickup_postal_code: "78205", pickup_lat: 29.4252, pickup_lng: -98.4946, dropoff_address: `${ref} dropoff`,
    dropoff_postal_code: "78209", dropoff_lat: 29.4760, dropoff_lng: -98.4651, recipient_name: "Synthetic", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: ref };
  const [{ id }] = await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload), `idem-${ref}`])) as [{ id: string }];
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3)));
  const { offers } = await withService(U.ops, (q) => dispatchRoute(q, plan.created[0]!.routeId, 3));
  await as(U.courier)((q) => q("select public.accept_offer($1)", [offers.find((o) => o.courier === U.courier)!.offerId]));
  return id;
}

afterAll(closePool);

describe("G27/G28 offline replay through the sync service (B25)", () => {
  it("applies a queued sequence with the device's capture time, idempotently, including a photo", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rg-sync-")); const store = new LocalFsStore(dir);
    const o = await assignedOrder("G27-SYNC");
    const captured = new Date(Date.now() - 2 * 3600e3).toISOString();      // captured 2 h ago in a dead zone
    const seq: SyncEvent[] = [
      { type: "transition", clientEventId: cid(), capturedAt: captured, orderId: o, from: "assigned", to: "arrived_pickup" },
      { type: "custody", clientEventId: cid(), capturedAt: captured, orderId: o, kind: "pickup_scan", barcode: "OFF-1" },
      { type: "transition", clientEventId: cid(), capturedAt: captured, orderId: o, from: "arrived_pickup", to: "picked_up" },
      { type: "transition", clientEventId: cid(), capturedAt: captured, orderId: o, from: "picked_up", to: "in_transit" },
      { type: "transition", clientEventId: cid(), capturedAt: captured, orderId: o, from: "in_transit", to: "arrived_dropoff" },
      { type: "custody", clientEventId: cid(), capturedAt: captured, orderId: o, kind: "delivery_photo",
        photo: { base64: PNG.toString("base64"), contentType: "image/png", sha256: createHash("sha256").update(PNG).digest("hex") } },
      { type: "transition", clientEventId: cid(), capturedAt: captured, orderId: o, from: "arrived_dropoff", to: "delivered" },
    ];
    const run = async () => { const out = []; for (const e of seq) out.push(await as(U.courier)((q) => applyCourierEvent(q, store, U.courier, e))); return out; };
    expect((await run()).map((r) => r.status)).toEqual(Array(7).fill("applied"));
    expect((await run()).map((r) => r.status)).toEqual(Array(7).fill("duplicate"));   // full replay after a lost response
    const ev = await withService(null, (q) => q<{ kind: string; captured_at: Date; received_at: Date; storage_path: string | null }>(
      "select kind, captured_at, received_at, storage_path from public.custody_events where order_id = $1 order by captured_at, kind", [o]));
    expect(ev.map((e) => e.kind).sort()).toEqual(["delivery_photo", "pickup_scan"]);
    expect(ev.every((e) => e.received_at.getTime() - e.captured_at.getTime() > 3600e3)).toBe(true);
    expect((await withService(null, (q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [o])))[0]!.status).toBe("delivered");
    await rm(dir, { recursive: true, force: true });
  });
  it("refuses evidence captured outside the 72 h window and reports conflicts instead of overwriting", async () => {
    const store = new LocalFsStore(await mkdtemp(path.join(tmpdir(), "rg-sync2-")));
    const o = await assignedOrder("G28-CONFLICT");
    await as(U.courier)((q) => q("select public.transition_order($1, 'arrived_pickup')", [o]));
    const old = await as(U.courier)((q) => applyCourierEvent(q, store, U.courier,
      { type: "custody", clientEventId: cid(), capturedAt: new Date(Date.now() - 73 * 3600e3).toISOString(), orderId: o, kind: "pickup_scan", barcode: "OLD" }));
    expect(old).toMatchObject({ status: "rejected", message: expect.stringMatching(/offline window/) });
    await as(U.ops)((q) => q("select public.transition_order($1, 'on_hold', 'merchant asked to pause')", [o]));
    const c = await as(U.courier)((q) => applyCourierEvent(q, store, U.courier,
      { type: "transition", clientEventId: cid(), capturedAt: new Date().toISOString(), orderId: o, from: "arrived_pickup", to: "picked_up" }));
    expect(c).toMatchObject({ status: "conflict", message: expect.stringContaining("on hold") });
    expect((await withService(null, (q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [o])))[0]!.status).toBe("on_hold");
    await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'scenario cleanup')", [o])).catch(() => {});
  });
  it("parcel labels: scans made without signal arrive once each, at the end they were made, and a wrong one is refused", async () => {
    const store = new LocalFsStore(await mkdtemp(path.join(tmpdir(), "rg-sync3-"))), o = await assignedOrder("LABEL-SYNC"), at = new Date(Date.now() - 600e3).toISOString();
    const [{ code }] = await as(U.alamo)((q) => q<{ code: string }>("select code from public.issue_labels(array[$1]::uuid[])", [o])) as [{ code: string }];
    const scan = (stage: "pickup" | "dropoff", label = `${code}-1`): SyncEvent => ({ type: "label_scan", clientEventId: cid(), capturedAt: at, orderId: o, label, stage });
    const step = (from: string, to: string): SyncEvent => ({ type: "transition", clientEventId: cid(), capturedAt: at, orderId: o, from, to });
    const seq = [scan("pickup"), step("assigned", "arrived_pickup"), step("arrived_pickup", "picked_up"), scan("dropoff"), scan("dropoff", "ZL2222222222-1")];
    const run = async () => { const out = []; for (const e of seq) out.push(await as(U.courier)((q) => applyCourierEvent(q, store, U.courier, e))); return out; };
    const first = await run();
    expect(first.map((r) => r.status)).toEqual(["applied", "applied", "applied", "applied", "rejected"]);
    expect(first[4]!.message).toContain("not on your route");
    expect((await run()).map((r) => r.status)).toEqual(["duplicate", "duplicate", "duplicate", "duplicate", "rejected"]);
    const kinds = await withService(null, (q) => q<{ kind: string }>("select kind from public.custody_events where order_id = $1 order by kind", [o]));
    expect(kinds.map((k) => k.kind)).toEqual(["dropoff_scan", "pickup_scan"]);
  });
});
