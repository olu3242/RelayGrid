import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { GUARDED_ROUTES, PERSONA_ROUTES, routeAllowed, type Workspace } from "@/server/workspaces";

/**
 * B38 (L18) — route-guard coverage. The workspace guard is a per-route layout (app/app/<route>/layout.tsx) and only wraps *pages*;
 * route handlers (route.ts) are never wrapped by a layout, and anything outside /app is outside the guard. This suite fails
 * the build when a new page or handler is added without an explicit, reviewed decision about who may reach it.
 */
const APP = path.join(process.cwd(), "src/app");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}
const toRoute = (file: string) => "/" + path.relative(APP, path.dirname(file)).split(path.sep).filter((s) => !/^\(.*\)$/.test(s)).join("/");
const files = walk(APP).filter((f) => /\/(page\.tsx|route\.ts)$/.test(f));
const pages = files.filter((f) => f.endsWith("page.tsx")).map((f) => ({ file: f, route: toRoute(f).replace(/\/$/, "") || "/" }));
const handlers = files.filter((f) => f.endsWith("route.ts")).map((f) => ({ file: f, route: toRoute(f), src: readFileSync(f, "utf8") }));

// Shared /app pages any signed-in user may open (the layout still requires a session).
const SHARED_APP_PAGES = ["/app", "/app/account", "/app/disabled", "/app/join", "/app/privacy"];
// Reviewed routes outside the /app guard, with the control that protects each one.
const PUBLIC: Record<string, string> = {
  "/": "marketing page; the pilot-interest form writes nothing without consent",
  "/signin": "sign-in",
  "/apply": "merchant application (B133); closed while its switch is off, one rate limit per visitor, a person decides",
  "/auth/signup": "sign-up; never discloses whether an account exists",
  "/join/[code]": "remembers an invitation code in a cookie; joining needs a session and the invited email",
  "/auth/mfa": "MFA challenge for the signed-in session",
  "/auth/password": "password change for the signed-in session (or recovery link)",
  "/auth/recover": "recovery request; never discloses whether an account exists",
  "/auth/confirm": "emailed link; opening it changes nothing, the button exchanges the one-time code",
  "/auth/refresh": "hosted session rotation",
  "/track/[token]": "unguessable, expiring tracking token; coverage only (D-006)",
  "/track/[token]/photo": "door photo for a valid tracking link of a finished delivery, off by default; rate limited, each view logged",
  "/api/health": "liveness, no data",
  "/api/ready": "readiness, schema sentinels only",
  "/api/webhooks/payments": "HMAC-signed provider events; refuses without a secret",
  "/api/webhooks/stripe": "HMAC-signed test-mode events; refuses without a secret and refuses live events",
  "/api/webhooks/checkr": "HMAC-signed test-environment results; refuses without a key",
  "/api/webhooks/twilio": "provider-signed text replies (STOP, START); refuses without its token",
  "/api/v1/orders": "B121: a merchant's revocable key, off by default; every command runs as the person who made the key",
  "/api/v1/orders/[id]": "B121: as /api/v1/orders; an order of another merchant is answered as not found",
  "/api/reports/[table]": "a revocable report key made by an HQ owner, off by default; read-only figures without personal data",
  "/api/v1/times": "B121: as /api/v1/orders; free delivery times only",
  "/api/uptime": "secret key compared in constant time; answers 404 without it; returns check names only",
  "/api/evidence": "signed, expiring link AND authorize_evidence_access (RLS) on every read",
  "/api/courier/sync": "signed-in courier session; every mutation re-authorized in SQL",
};
// A handler must show one of these server-side checks in its own source (layouts do not wrap handlers).
const AUTH_CHECKS = /\b(requirePlatformRole|asUser|getSession|verifyWebhook|verifyStripeSignature|verifyCheckrSignature|verifyTwilioSignature|tracking_photo|merchantApi|reportFeed|verifyUptimeKey|verifyEvidenceLink|hostedIdentity)\s*\(/;
const UNAUTHENTICATED_HANDLERS = ["/api/health", "/api/ready"];        // return no tenant data

describe("B38 route-guard coverage", () => {
  it("B48: every persona route has its own guarding layout (the shared /app layout persists across client navigation)", () => {
    for (const g of GUARDED_ROUTES) {
      const src = readFileSync(path.join(APP, g.slice(1), "layout.tsx"), "utf8");
      expect(src, g).toContain(`<WorkspaceGuard route="${g}">`);
    }
    expect(readFileSync(path.join(APP, "app/layout.tsx"), "utf8")).not.toMatch(/routeAllowed\(/);
  });

  it("found the application's pages and handlers", () => {
    expect(pages.length).toBeGreaterThanOrEqual(20);
    expect(handlers.length).toBeGreaterThanOrEqual(7);
  });

  it("every /app workspace page is owned by a persona route or is an explicit shared page", () => {
    const orphans = pages.filter((p) => p.route === "/app" || p.route.startsWith("/app/"))
      .filter((p) => !SHARED_APP_PAGES.includes(p.route) && !GUARDED_ROUTES.some((g) => p.route === g || p.route.startsWith(`${g}/`)));
    expect(orphans.map((o) => o.route)).toEqual([]);
  });

  it("every persona route has a page (no dead navigation)", () => {
    const routes = new Set(pages.map((p) => p.route));
    expect(GUARDED_ROUTES.filter((g) => !routes.has(g))).toEqual([]);
  });

  it("every page or handler outside /app is on the reviewed public list", () => {
    const outside = [...pages, ...handlers].map((x) => x.route).filter((r) => r !== "/app" && !r.startsWith("/app/"));
    expect(outside.filter((r) => !(r in PUBLIC))).toEqual([]);
    expect(Object.keys(PUBLIC).filter((r) => !outside.includes(r))).toEqual([]);        // no stale allowlist entries
  });

  it("every route handler performs its own server-side check (layouts never wrap handlers)", () => {
    const unchecked = handlers.filter((h) => !UNAUTHENTICATED_HANDLERS.includes(h.route) && !AUTH_CHECKS.test(h.src)).map((h) => h.route);
    expect(unchecked).toEqual([]);
  });

  it("handlers under a persona route check a role, not just a session", () => {
    const appHandlers = handlers.filter((h) => h.route.startsWith("/app/"));
    expect(appHandlers.length).toBeGreaterThanOrEqual(3);
    // platform exports name the roles; the merchant statement is refused in SQL unless the caller is org owner/admin/finance
    // the privacy export returns only the caller's own data (my_data_export reads auth.uid())
    // B80: the invoice document is refused in SQL unless the caller is the merchant's owner/admin/finance or platform finance
    // B96: a proof photo link is authorized and logged in SQL for each viewer
    for (const h of appHandlers) expect(/authorize_evidence_access\(|requirePlatformRole\(|merchant_statement\(|my_data_export\(|merchant_invoice_document\(/.test(h.src), h.route).toBe(true);
  });

  it("routeAllowed: personas reach only their own workspaces (including nested paths)", () => {
    const ws = (persona: string, enabled = true): Workspace => ({ organization_id: null, organization_name: null, organization_kind: null, role: null, persona, enabled });
    expect(routeAllowed([ws("merchant")], "/app/merchant/statement")).toBe(true);
    expect(routeAllowed([ws("merchant")], "/app/finance")).toBe(false);
    expect(routeAllowed([ws("merchant")], "/app/finance/export")).toBe(false);
    expect(routeAllowed([ws("finance")], "/app/economics/export")).toBe(true);
    expect(routeAllowed([ws("courier")], "/app/courierx")).toBe(true);         // not a prefix match: no workspace owns it
    expect(routeAllowed([ws("hq", false)], "/app/hq")).toBe(false);           // disabled workspace grants nothing
    expect(routeAllowed([ws("customer")], "/app/disabled")).toBe(true);
    for (const [persona, rs] of Object.entries(PERSONA_ROUTES)) for (const r of rs) expect(routeAllowed([ws(persona)], r.href), `${persona} ${r.href}`).toBe(true);
  });
});
