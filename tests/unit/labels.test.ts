import { describe, expect, it } from "vitest";
import jsQR from "jsqr";
import { labelText, labelUrl, readLabel, stageOf } from "@/domains/labels/label";
import { applyResults, due, enqueue, prune, type QueueItem } from "@/domains/offline/queue";
import { qrCode } from "@/lib/qr";
import { raster } from "../_qr";

const CODE = "ZL7KMNPQRS23";
describe("parcel labels", () => {
  it("the printed picture is read back by the reader in the page", () => {
    const url = labelUrl("https://relaygrid.vercel.app", CODE, 12), { data, width, height } = raster(qrCode(url), 4);
    expect(jsQR(data, width, height)?.data).toBe(url);
    expect(readLabel(url)).toEqual({ code: CODE, package: 12 });
  });
  it("reads a typed code in any case and refuses everything else", () => {
    expect(readLabel(" zl7kmnpqrs23-1 ")).toEqual({ code: CODE, package: 1 });
    for (const t of ["", CODE, `${CODE}-0`, `${CODE}-123`, "ZL7KMNPQRSI1-1", "5901234123457"]) expect(readLabel(t), t).toBeNull();
    expect(labelText(CODE, 2)).toBe(`${CODE}-2`);
  });
  it("the order's status says which scan is due", () => {
    expect(["assigned", "arrived_pickup", "picked_up", "in_transit", "arrived_dropoff", "delivered", "ready_for_pickup"].map(stageOf)).toEqual(["pickup", "pickup", "dropoff", "dropoff", "dropoff", null, null]);
  });
  it("a refused scan holds up nothing after it and goes away; a refused step still does", () => {
    const A = "30000000-0000-0000-0000-00000000000a";
    let q: QueueItem[] = enqueue([], { type: "label_scan", orderId: A, label: `${CODE}-1`, stage: "pickup" }, "s1", 0);
    q = applyResults(q, [{ clientEventId: "off-s1", status: "rejected", message: "no" }], 1);
    q = enqueue(q, { type: "transition", orderId: A, from: "assigned", to: "arrived_pickup" }, "t1", 2);
    expect(due(q, 3).send.map((i) => i.clientEventId)).toEqual(["off-t1"]);
    expect(prune(q, 20 * 60_000).map((i) => i.clientEventId)).toEqual(["off-t1"]);
  });
});
