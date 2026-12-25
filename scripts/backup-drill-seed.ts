/**
 * B33 drill fixture: one synthetic delivery with photo evidence written to EVIDENCE_DIR, so the drill restores real objects.
 * B68: plus money and work in flight, so every check compares real rows: settlement (ledger), a simulated payment captured
 * through the provider-event path, a booked-but-unplanned order (running workflow) and the intervention queue with history.
 */
import { createHash } from "node:crypto";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { applyCourierEvent } from "@/server/services/courier-sync";
import { LocalFsStore } from "@/server/adapters/storage";

const U = { fin: "00000000-0000-0000-0000-0000000000f3", ops: "00000000-0000-0000-0000-0000000000f2", alamo: "00000000-0000-0000-0000-0000000000a2", courier: "00000000-0000-0000-0000-0000000000e1" };
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function main() {
  const store = new LocalFsStore(process.env.EVIDENCE_DIR!);
  const payload = { pickup_address: "DRILL 300 Alamo Plaza", pickup_postal_code: "78205", pickup_lat: 29.4252, pickup_lng: -98.4946, dropoff_address: "DRILL 6000 Broadway",
    dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651, recipient_name: "Synthetic", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: "DRILL-1" };
  const [{ id }] = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", ["10000000-0000-0000-0000-00000000000a", JSON.stringify(payload), "idem-drill-1"]))) as [{ id: string }];
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  const plan = await withService(U.ops, (q) => planTerritory(q, "20000000-0000-0000-0000-000000000001", new Date(Date.now() + 3600e3)));
  const { offers } = await withService(U.ops, (q) => dispatchRoute(q, plan.created[0]!.routeId, 3));
  await as(U.courier)((q) => q("select public.accept_offer($1)", [offers.find((o) => o.courier === U.courier)!.offerId]));
  const at = new Date().toISOString(); let n = 0; const cid = () => `off-drill-${++n}-${Date.now()}`;
  const steps = [
    { type: "transition", from: "assigned", to: "arrived_pickup" }, { type: "custody", kind: "pickup_scan", barcode: "DRILL-SCAN" },
    { type: "transition", from: "arrived_pickup", to: "picked_up" }, { type: "transition", from: "picked_up", to: "in_transit" },
    { type: "transition", from: "in_transit", to: "arrived_dropoff" },
    { type: "custody", kind: "delivery_photo", photo: { base64: PNG.toString("base64"), contentType: "image/png", sha256: createHash("sha256").update(PNG).digest("hex") } },
    { type: "transition", from: "arrived_dropoff", to: "delivered" },
  ] as const;
  for (const s of steps) {
    const r = await as(U.courier)((q) => applyCourierEvent(q, store, U.courier, { ...s, clientEventId: cid(), capturedAt: at, orderId: id } as never));
    if (r.status !== "applied") throw new Error(`drill seed step failed: ${JSON.stringify(r)}`);
  }
  const ORG = "10000000-0000-0000-0000-00000000000a";
  await as(U.fin)((q) => q("select public.settle_order($1)", [id]));
  const [{ pi }] = (await withService(null, (q) => q<{ pi: string }>("select public.create_payment_intent($1, $2, 1500, 'drill-pi-1')::text pi", [ORG, id]))) as [{ pi: string }];
  for (const [ev, to] of [["drill_auth", "AUTHORIZED"], ["drill_capture", "CAPTURED"]] as const) {
    await withService(null, (q) => q("select public.receive_provider_event($1)", [JSON.stringify({ id: ev, type: "payment." + to.toLowerCase(), intent_id: pi, to, amount_cents: 1500 })]));
  }
  const [{ id: open }] = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG,
    JSON.stringify({ ...payload, merchant_reference: "DRILL-2" }), "idem-drill-2"]))) as [{ id: string }];
  const iv = await withService(null, (q) => q<{ r: unknown }>("select public.refresh_interventions() r"));
  console.log(JSON.stringify({ seeded_order: id, payment_intent: pi, open_order: open, interventions: iv[0]!.r }));
  await closePool();
}
void main();
