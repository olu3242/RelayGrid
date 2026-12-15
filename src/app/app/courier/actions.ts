"use server";
import { randomUUID } from "node:crypto";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { storeFromEnv } from "@/server/adapters/storage";
import { storeEvidence } from "@/server/services/evidence";
import { chicagoLocalToIso } from "@/lib/time";

const P = "/app/courier";

export async function saveProfile(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.upsert_my_courier_profile($1)", [JSON.stringify({
      vehicle_type: str(f, "vehicle_type"), capacity_parcels: num(f, "capacity_parcels"), max_weight_grams: num(f, "max_weight_grams"),
      service_radius_miles: num(f, "service_radius_miles"), home_lat: num(f, "home_lat"), home_lng: num(f, "home_lng"),
      vehicle_cost_cents_per_mile: num(f, "vehicle_cost_cents_per_mile"),
    })]));
    return "Profile saved.";
  });
}

export async function addAvailability(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.set_my_availability($1, $2)", [chicagoLocalToIso(str(f, "start")), chicagoLocalToIso(str(f, "end"))]));
    return "Availability added.";
  });
}

export async function clearAvailability(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.clear_my_availability($1)", [str(f, "id")])); return "Availability removed."; });
}

export async function respondOffer(f: FormData) {
  return act(P, async () => {
    const accept = str(f, "decision") === "accept";
    await asUser((q) => accept ? q("select public.accept_offer($1)", [str(f, "offer")]) : q("select public.reject_offer($1, $2)", [str(f, "offer"), str(f, "reason") || "declined"]));
    return accept ? "Route accepted. Drive safe." : "Offer declined — declining never affects your future offers.";
  });
}

export async function advance(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), str(f, "to"), str(f, "reason") || null]));
    return `Marked ${str(f, "to").replaceAll("_", " ")}.`;
  });
}

/** Evidence capture (B26): validated (type allowlist, magic bytes, 10 MB, SHA-256), stored via the EvidenceStore, registered in the DB. */
export async function captureEvidence(f: FormData) {
  return act(P, async () => {
    const order = str(f, "order"), kind = str(f, "kind");
    const clientEventId = str(f, "client_event_id") || `web-${randomUUID()}`;
    let sha: string | null = null, storagePath: string | null = null;
    const file = f.get("file");
    if (file instanceof File && file.size > 0) {
      const bytes = Buffer.from(await file.arrayBuffer());
      const stored = await asUser((q) => storeEvidence(q, storeFromEnv(), { orderId: order, kind, bytes, contentType: file.type,
        expectedSha256: str(f, "sha256") || undefined }));
      sha = stored.sha256; storagePath = stored.key;
    } else if (kind !== "pickup_scan" && kind !== "return_handoff") {
      throw new Error("A photo is required for this evidence type.");
    }
    await asUser((q) => q("select public.record_custody_event($1, $2, $3, $4, $5, $6, $7, $8, now())", [order, kind, clientEventId, sha, storagePath,
      JSON.stringify({ barcode: str(f, "barcode") || undefined }), num(f, "lat"), num(f, "lng")]));
    return `${kind.replaceAll("_", " ")} recorded${sha ? ` (sha256 ${sha.slice(0, 12)}…)` : ""}.`;
  });
}

export async function verifyPin(f: FormData) {
  return act(P, async () => {
    const ok = await asUser(async (q) => (await q<{ ok: boolean }>("select public.verify_delivery_pin($1, $2, $3) ok", [str(f, "order"), str(f, "pin"), `web-${randomUUID()}`]))[0]!.ok);
    if (!ok) throw new Error("PIN did not match.");
    return "Recipient PIN verified.";
  });
}

export async function reportFailure(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.report_delivery_failure($1, $2, $3)", [str(f, "order"), str(f, "kind"), str(f, "description")]));
    return "Failure reported; operations has an exception to work.";
  });
}

export async function releaseRoute(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.courier_release_route($1, $2)", [str(f, "route"), str(f, "reason")])); return "Route released back to operations."; });
}
