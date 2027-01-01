import { supabaseAuthConfig } from "@/server/adapters/supabase-auth";
import { inferenceFromEnv } from "@/server/adapters/inference";
import { proxyTrust } from "@/server/client-address";
import { switchMissing } from "@/server/connection-settings";
import { messagingMissing } from "@/server/adapters/messaging";

/**
 * B81 provider readiness, one row per adapter, computed from configuration NAMES only (values are never read out or
 * returned). "Configured" means the adapter would start; it is not hosted verification. No row can report HOSTED_VERIFIED:
 * that status needs a hosted run with committed evidence, which BLK-001 prevents.
 */
export type Adapter = "geocoding" | "supabase_auth" | "storage" | "routing" | "payments" | "payouts" | "screening" | "email" | "sms" | "ai" | "accounting" | "request_attribution";
export type ReadinessStatus =
  | "LOCAL_ONLY"              // a local/synthetic adapter is active; fine for local/CI, not a hosted capability
  | "CONFIGURED_UNVERIFIED"  // hosted adapter selected and its configuration is complete; never run against the provider
  | "MISSING_CONFIG"         // hosted adapter selected but configuration is incomplete or invalid (startup refuses)
  | "SIMULATED"              // only a simulator exists; real provider not contracted
  | "CAPTURE_ONLY"           // messages are recorded, never sent (external communications are NO-GO)
  | "DISABLED"               // optional capability switched off
  | "NOT_INTEGRATED";        // no adapter for a real provider exists yet
export interface ProviderReadiness { adapter: Adapter; mode: string; status: ReadinessStatus; detail: string; missing: string[]; blocker: string | null; local_evidence: string }

type Env = Record<string, string | undefined>;
const missing = (env: Env, keys: string[]) => keys.filter((k) => !env[k]);

export function providerReadiness(env: Env = process.env): ProviderReadiness[] {
  const rows: ProviderReadiness[] = [];
  const add = (r: ProviderReadiness) => rows.push(r);

  const auth = env.AUTH_MODE ?? "local";
  if (auth === "supabase") {
    let detail = "hosted adapter configuration complete", status: ReadinessStatus = "CONFIGURED_UNVERIFIED";
    try { supabaseAuthConfig(env); } catch (e) { status = "MISSING_CONFIG"; detail = (e as Error).message; }
    add({ adapter: "supabase_auth", mode: "supabase", status, detail, missing: missing(env, ["SUPABASE_URL", "SUPABASE_ANON_KEY", "AUTH_SITE_URL", "SUPABASE_EXPECTED_REF"]),
      blocker: "BLK-001", local_evidence: "HOSTED-VERIFICATION.md §1 (UNIT/INT against a GoTrue contract double)" });
  } else add({ adapter: "supabase_auth", mode: "local", status: "LOCAL_ONLY", detail: "synthetic local sign-in (refused outside local/CI)", missing: [], blocker: "BLK-001",
    local_evidence: "wave-d-identity, supabase-auth.test.ts" });

  const ev = env.EVIDENCE_BACKEND ?? "local";
  if (ev === "supabase") {
    const m = missing(env, ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "EVIDENCE_BUCKET"]);
    add({ adapter: "storage", mode: "supabase", status: m.length ? "MISSING_CONFIG" : "CONFIGURED_UNVERIFIED", detail: m.length ? "private bucket adapter needs server-only configuration" : "private bucket adapter configured",
      missing: m, blocker: "BLK-001", local_evidence: "storage.test.ts (recorded Storage REST contract), wave-c evidence" });
  } else add({ adapter: "storage", mode: ev, status: ev === "local" ? "LOCAL_ONLY" : "NOT_INTEGRATED", detail: ev === "local" ? "local filesystem evidence store" : `EVIDENCE_BACKEND=${ev} has no adapter`,
    missing: [], blocker: "BLK-001", local_evidence: "wave-c evidence, evidence retention tests" });

  add(env.OSRM_URL
    ? { adapter: "routing", mode: "osrm", status: "CONFIGURED_UNVERIFIED", detail: "OSRM configured; quality ROAD_NETWORK_LOCAL only after a San Antonio extract is verified", missing: [], blocker: "BLK-007", local_evidence: "routing tests on a synthetic grid (B60)" }
    : { adapter: "routing", mode: "approximate", status: "LOCAL_ONLY", detail: "haversine x detour factor, labelled APPROXIMATE (never verified road distance)", missing: ["OSRM_URL"], blocker: "BLK-007", local_evidence: "routing.test.ts" });

  const geo = env.GEOCODER || "off";
  add({ adapter: "geocoding", mode: geo, status: geo === "off" ? "DISABLED" : geo === "nominatim" && !env.GEOCODER_URL ? "MISSING_CONFIG" : "CONFIGURED_UNVERIFIED",
    detail: geo === "off" ? "people enter coordinates by hand" : "addresses are sent to the geocoder; a result outside the typed ZIP is refused",
    missing: geo === "nominatim" ? missing(env, ["GEOCODER_URL"]) : [], blocker: geo === "off" ? "geocoder choice (founder)" : null, local_evidence: "locate.test.ts, launch.spec.ts" });

  const hook = env.PAYMENTS_WEBHOOK_SECRET ? [] : ["PAYMENTS_WEBHOOK_SECRET"];
  // B111/B112: test-mode connections replace the simulated row once any of their settings is present
  const test = (adapter: "payments" | "payouts" | "screening", key: "card_payments_test" | "payouts_test" | "screening_test", mode: string, started: boolean, blocker: string) => {
    if (!started) return false;
    const m = switchMissing(key, env);
    add({ adapter, mode, status: m.length ? "MISSING_CONFIG" : "CONFIGURED_UNVERIFIED", detail: "provider test mode only; live keys and live events are refused; also needs its switch in Settings", missing: m, blocker, local_evidence: "wave-k-connections.test.ts, launch.spec.ts (stand-ins, not the provider)" });
    return true;
  };
  if (!test("payments", "card_payments_test", "stripe_test", !!env.STRIPE_TEST_SECRET_KEY, "BLK-003")) add({ adapter: "payments", mode: "simulated", status: "SIMULATED", detail: "simulated provider only; webhook endpoint refuses events without a secret", missing: hook, blocker: "BLK-003", local_evidence: "wave-g callbacks, wave-h-finance" });
  if (!test("payouts", "payouts_test", "stripe_test", !!env.STRIPE_TEST_SECRET_KEY, "BLK-003")) add({ adapter: "payouts", mode: "simulated", status: "SIMULATED", detail: "courier and fleet payout lifecycle on the simulated provider; no funds move", missing: hook, blocker: "BLK-003", local_evidence: "wave-f WF17, 99_b80_finance.sql" });
  if (!test("screening", "screening_test", "checkr_test", !!env.CHECKR_TEST_API_KEY, "BLK-004")) add({ adapter: "screening", mode: "simulated", status: "SIMULATED", detail: "simulated screening; never shown as a completed check", missing: [], blocker: "BLK-004", local_evidence: "courier eligibility tests" });
  const message = (channel: "email" | "sms") => {
    let m: string[] | null; try { m = messagingMissing(env, channel); } catch (e) { m = [(e as Error).message]; }
    if (m) add({ adapter: channel, mode: channel === "email" ? "resend" : "twilio", status: m.length ? "MISSING_CONFIG" : "CONFIGURED_UNVERIFIED", detail: "sends only while a switch in Settings is on", missing: m,
      blocker: channel === "email" ? "sender domain" : "sender number; 10DLC registration", local_evidence: "wave-k-connections.test.ts, launch.spec.ts (stand-ins, not the provider)" });
    return !!m;
  };
  if (!message("email")) add({ adapter: "email", mode: "capture", status: "CAPTURE_ONLY", detail: "notifications captured from templates; no provider, nothing is sent", missing: [], blocker: "external communications NO-GO", local_evidence: "notification capture tests" });
  if (!message("sms")) add({ adapter: "sms", mode: "capture", status: "CAPTURE_ONLY", detail: "recorded as blocked_external_disabled (D-017/D-018)", missing: [], blocker: "external communications NO-GO; 10DLC", local_evidence: "notification capture tests" });

  const inf = inferenceFromEnv(env);
  add(inf.provider
    ? { adapter: "ai", mode: inf.provider.id, status: "CONFIGURED_UNVERIFIED", detail: "model configured; also needs DB inference_mode=enabled and a monthly budget", missing: [], blocker: "approved spend", local_evidence: "inference.test.ts, agent governance tests" }
    : { adapter: "ai", mode: "deterministic", status: "DISABLED", detail: `deterministic agents only (${inf.reason})`, missing: [], blocker: null, local_evidence: "inference.test.ts" });
  add({ adapter: "accounting", mode: "export", status: "NOT_INTEGRATED", detail: "ledger journal export only (rows marked simulated); no accounting system mapping", missing: [], blocker: "accounting system choice (founder)", local_evidence: "ledger export tests" });

  let trust = "", ok = true;
  try { trust = proxyTrust(env).kind; } catch (e) { ok = false; trust = (e as Error).message; }
  add({ adapter: "request_attribution", mode: ok ? trust : "invalid", status: !ok ? "MISSING_CONFIG" : trust === "first" ? "LOCAL_ONLY" : "CONFIGURED_UNVERIFIED",
    detail: ok ? `client address from ${trust === "first" ? "leftmost x-forwarded-for (local/CI only)" : trust}` : trust,
    missing: missing(env, ["TRUSTED_PROXY", "RATE_LIMIT_SALT"]), blocker: null, local_evidence: "client-address.test.ts" });
  return rows;
}
