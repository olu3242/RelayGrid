"use server";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { geocoderFromEnv } from "@/server/adapters/routing";
import { locateAddress } from "@/server/services/locate";
import { storeFromEnv } from "@/server/adapters/storage";
import { storeEvidence } from "@/server/services/evidence";
import { checkPhotos } from "@/server/services/photo-check";
import { log } from "@/server/log";
import { chicagoLocalToIso } from "@/lib/time";
import { dbErrorMessage, withService } from "@/server/db";
import { withFlash } from "@/lib/flash";
import { STAGE_WORD, type LabelStage } from "@/domains/labels/label";
import { hit } from "@/server/rate-limit";
import { offerRescue } from "@/server/services/rescue";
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
      after(() => checkPhotos(3).catch((e: unknown) => log.warn("photo check not run", { error: (e as Error).message })));   // off unless switched on; the courier never waits
    } else if (!["pickup_scan", "return_handoff", "label_problem"].includes(kind)) {
      throw new Error("A photo is required for this evidence type.");
    }
    await asUser((q) => q("select public.record_custody_event($1, $2, $3, $4, $5, $6, $7, $8, now())", [order, kind, clientEventId, sha, storagePath,
      JSON.stringify({ barcode: str(f, "barcode") || undefined, stage: str(f, "stage") || undefined, note: str(f, "note").slice(0, 200) || undefined }), num(f, "lat"), num(f, "lng")]));
    return `${kind.replaceAll("_", " ")} recorded${sha ? ` (sha256 ${sha.slice(0, 12)}…)` : ""}.`;
  });
}

/** The code of a parcel, typed or sent by a browser without scripts. The database finds the order and says whether this is the pickup or the drop-off. */
export async function scanLabel(f: FormData) {
  return act(P, async () => {
    const r = (await asUser((q) => q<{ r: { stage: LabelStage; reference: string | null; scanned: number; packages: number } }>("select public.record_label_scan($1, $2) r", [str(f, "label"), `web-${randomUUID()}`])))[0]!.r;
    return `${STAGE_WORD[r.stage]} scan recorded${r.reference ? ` for ${r.reference}` : ""}: ${r.scanned} of ${r.packages}.`;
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

/** B127: one more order for a route that has not started. Saying no changes nothing. */
export async function answerAddition(f: FormData) {
  return act(P, async () => {
    const s = await asUser(async (q) => (await q<{ s: string }>("select public.answer_route_addition($1, $2) s", [str(f, "id"), str(f, "answer") === "yes"]))[0]!.s);
    if (s === "accepted") return "Added. Your route and your pay are updated.";
    if (s === "declined") return "Declined. Your route and your pay stay the same.";
    throw new Error("This request is no longer open. Your route and your pay stay the same.");
  });
}

/** B132: the courier cannot go on; the parcels on board are offered to other couriers, who come to them. */
export async function cannotGoOn(f: FormData) {
  return act(P, async () => {
    const { r, sub } = await asUser(async (q, s) => ({ sub: s.sub, r: (await q<{ r: { new_route: string | null; held: number; paid_cents: number } }>("select public.rescue_route($1, $2, $3) r", [str(f, "route"), str(f, "reason"),
      str(f, "lat") && str(f, "lng") ? JSON.stringify({ lat: num(f, "lat"), lng: num(f, "lng") }) : null]))[0]!.r }));
    if (r.new_route) await withService(sub, (q) => offerRescue(q, r.new_route!)).catch(() => 0);   // the worker asks again
    return `Your route is stopped. You are paid $${(r.paid_cents / 100).toFixed(2)} for what you did.${r.held ? " Keep the parcels with you: another courier comes to take them." : ""}`;
  });
}

/** B129: called by the page while the courier shares. Nothing is stored but the newest position, and that only until the route ends. */
export async function sharePosition(route: string, lat: number, lng: number): Promise<{ ok: boolean }> {
  try {
    if (![lat, lng].every(Number.isFinite)) return { ok: false };
    const sub = await asUser(async (_q, s) => s.sub);                    // the limit has its own transaction: one connection at a time
    if (!(await hit("courier_sync_user", sub)).allowed) return { ok: false };
    await asUser((q) => q("select public.share_position($1, $2, $3)", [route, lat, lng]));
    return { ok: true };
  } catch { return { ok: false }; }
}
export async function stopSharing(): Promise<void> { await asUser((q) => q("select public.stop_sharing()")); }

export async function releaseRoute(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.courier_release_route($1, $2)", [str(f, "route"), str(f, "reason")])); return "Route released back to operations."; });
}

/** B112: the provider's own test pages. Nothing typed there passes through Ziplogistics. */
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
