import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";
import { z } from "zod";
import type { Q } from "../db";
import { dbErrorMessage } from "../db";
import type { EvidenceStore } from "../adapters/storage";
import { storeEvidence } from "./evidence";
import type { ServerResult } from "@/domains/offline/queue";

const Base = { clientEventId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/), capturedAt: z.iso.datetime() };
export const SyncEvent = z.discriminatedUnion("type", [
  z.object({ ...Base, type: z.literal("transition"), orderId: z.uuid(), from: z.string().max(30), to: z.string().max(30), reason: z.string().max(500).optional() }),
  z.object({ ...Base, type: z.literal("custody"), orderId: z.uuid(), kind: z.enum(["pickup_scan", "pickup_photo", "delivery_photo", "failed_attempt_photo", "return_handoff", "label_problem"]), stage: z.enum(["pickup", "dropoff"]).optional(),
    barcode: z.string().max(120).optional(), lat: z.number().optional(), lng: z.number().optional(),
    photo: z.object({ base64: z.string().max(Math.ceil(MAX_PHOTO_BYTES / 3) * 4), contentType: z.string().max(40), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional() }),
  z.object({ ...Base, type: z.literal("label_scan"), orderId: z.union([z.uuid(), z.literal("")]), label: z.string().max(300), stage: z.enum(["pickup", "dropoff"]).optional() }),
]);
export type SyncEvent = z.infer<typeof SyncEvent>;

const TRANSIENT = /ECONNRESET|ECONNREFUSED|timeout|terminat|could not serialize|deadlock/i;

/**
 * Apply one queued courier event as the signed-in courier (RLS + guarded RPCs decide; nothing is trusted from the device
 * except what the courier observed). Each event runs in its own transaction so one conflict never blocks the others.
 */
export async function applyCourierEvent(q: Q, store: EvidenceStore, courier: string, e: SyncEvent): Promise<ServerResult> {
  const id = e.clientEventId;
  try {
    if (e.type === "label_scan") {
      const [dup] = await q("select 1 from public.custody_events where courier_user_id = $1 and client_event_id = $2", [courier, id]);
      if (dup) return { clientEventId: id, status: "duplicate" };
      await q("select public.record_label_scan($1, $2, $3, null, null, $4)", [e.label, id, e.stage ?? null, e.capturedAt]);
      return { clientEventId: id, status: "applied" };
    }
    if (e.type === "custody") {
      const [dup] = await q("select 1 from public.custody_events where courier_user_id = $1 and client_event_id = $2", [courier, id]);
      if (dup) return { clientEventId: id, status: "duplicate" };
      let sha: string | null = null, key: string | null = null;
      if (e.photo) {
        const s = await storeEvidence(q, store, { orderId: e.orderId, kind: e.kind, bytes: Buffer.from(e.photo.base64, "base64"), contentType: e.photo.contentType, expectedSha256: e.photo.sha256 });
        sha = s.sha256; key = s.key;
      }
      await q("select public.record_custody_event($1, $2, $3, $4, $5, $6, $7, $8, $9)", [e.orderId, e.kind, id, sha, key,
        JSON.stringify({ barcode: e.barcode, stage: e.stage, captured_offline: true }), e.lat ?? null, e.lng ?? null, e.capturedAt]);
      return { clientEventId: id, status: "applied" };
    }
    const [r] = await q<{ r: string }>("select public.apply_offline_transition($1, $2, $3, $4, $5, $6) r", [e.orderId, e.from, e.to, id, e.capturedAt, e.reason ?? null]);
    if (r!.r === "applied" || r!.r === "duplicate") return { clientEventId: id, status: r!.r };
    const now = r!.r.slice("conflict:".length);
    const what = now === "reassigned" ? "this order was taken off your route" : `order is now ${now.replaceAll("_", " ")}`;
    return { clientEventId: id, status: "conflict", message: `${what}; your offline step (${e.from} → ${e.to}) was not applied` };
  } catch (err) {
    const msg = dbErrorMessage(err);
    return { clientEventId: id, status: TRANSIENT.test(String((err as Error).message)) ? "retry" : "rejected", message: msg };
  }
}
