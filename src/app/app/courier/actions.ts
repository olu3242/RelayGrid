"use server";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { geocoderFromEnv } from "@/server/adapters/routing";
import { locateAddress } from "@/server/services/locate";
import { storeFromEnv } from "@/server/adapters/storage";
import { storeEvidence } from "@/server/services/evidence";
import { chicagoLocalToIso } from "@/lib/time";
import { dbErrorMessage, withService } from "@/server/db";
import { withFlash } from "@/lib/flash";
import type { Features } from "@/server/connection-settings";
import { startPayoutSetup, startTestScreening } from "@/server/services/connections";
import { env } from "@/server/env";
import { SimulatedScreeningProvider } from "@/server/adapters/payments";

const P = "/app/courier";
const SCREENING_CONSENT_VERSION = "screening-consent-v1";

export async function saveProfile(f: FormData) {
  return act(P, async () => {
    let home = { lat: num(f, "home_lat"), lng: num(f, "home_lng") };
    const address = str(f, "home_address"), zip = str(f, "home_zip"), geocoder = geocoderFromEnv();
    if (address && geocoder) {                               // looked up once; only the coordinates are stored
      const hit = await locateAddress(address, zip, geocoder);
      if (!hit) throw new Error("That start address could not be found in its ZIP code. Nothing was saved.");
      home = hit;
    }
    await asUser((q) => q("select public.upsert_my_courier_profile($1)", [JSON.stringify({
      vehicle_type: str(f, "vehicle_type"), capacity_parcels: num(f, "capacity_parcels"), max_weight_grams: num(f, "max_weight_grams"),
      service_radius_miles: num(f, "service_radius_miles"), home_lat: home.lat, home_lng: home.lng,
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

/** B123: taking a shift publishes those hours as availability; it promises no pay. */
export async function shift(f: FormData) {
  return act(P, async () => {
    const claim = str(f, "op") === "claim";
    await asUser((q) => q(claim ? "select public.claim_shift($1)" : "select public.release_shift($1)", [str(f, "id")]));
    return claim ? "The hours are yours. Offers come while you are on shift; you decide on each one." : "You gave the hours back.";
  });
}

export async function respondOffer(f: FormData) {
  return act(P, async () => {
    const accept = str(f, "decision") === "accept";
    if (!accept) {
      await asUser((q) => q("select public.reject_offer($1, $2)", [str(f, "offer"), str(f, "reason") || "declined"]));
      return "Offer declined — declining never affects your future offers.";
    }
    // accept_offer returns null when the offer expired or (B61) no longer clears the pay floors; nothing was accepted then
    const r = await asUser(async (q) => {
      const [a] = await q<{ route: string | null }>("select public.accept_offer($1)::text route", [str(f, "offer")]);
      const [o] = await q<{ status: string }>("select status from public.route_offers where id = $1", [str(f, "offer")]);
      return { route: a?.route ?? null, status: o?.status };
    });
    if (!r?.route) throw new Error(r?.status === "withdrawn" ? "This offer was withdrawn because its pay no longer meets the courier floors. Nothing was accepted." : "This offer has expired. Nothing was accepted.");
    return "Route accepted. Drive safe.";
  });
}

export async function advance(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), str(f, "to"), str(f, "reason") || null]));
    return `Marked ${str(f, "to").replaceAll("_", " ")}.`;
  });
}

/** Evidence capture (B26): validated (type allowlist, magic bytes, size, SHA-256), stored via the EvidenceStore, registered in the DB. */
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

/** B112: the provider's own test pages. Nothing typed there passes through RelayGrid. */
export async function openProvider(f: FormData) {
  let url: string;
  try { url = str(f, "to") === "payouts" ? await startPayoutSetup(await asUser(async (_q, s) => s.sub)) : await startTestScreening(str(f, "id")); }
  catch (e) { redirect(withFlash(P, "error", dbErrorMessage(e))); }
  redirect(url);
}

/** B58: screening consent (simulated provider in the pilot; no real background check is started, BLK-004). */
export async function screening(f: FormData) {
  return act(P, async () => {
    if (str(f, "op") === "withdraw") { await asUser((q) => q("select public.withdraw_screening_consent($1)", [str(f, "id")])); return "Consent withdrawn. You stay unable to receive offers until a new screening is valid."; }
    if (f.get("consent") !== "on") throw new Error("Screening needs your explicit consent.");
    const id = await asUser(async (q) => (await q<{ id: string }>("select public.request_screening(true, $1)::text id", [SCREENING_CONSENT_VERSION]))[0]!.id);
    const on = await asUser(async (q) => (await q<{ f: Features }>("select public.features_on() f"))[0]!.f);
    if (on.screening_test) return "Consent recorded. Continue on the screening provider's test page.";
    // Otherwise only the simulated provider exists. It answers in local and CI; anywhere else the request waits for a contracted provider (BLK-004).
    if (!["local", "ci"].includes(env().APP_ENV)) return "Consent recorded. No screening provider is connected yet, so the check stays requested (BLK-004).";
    const r = new SimulatedScreeningProvider().result(id);
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3::date, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
    return `Consent recorded. Simulated provider result: ${r.result} until ${r.expiresOn} — not a real background check.`;
  });
}
