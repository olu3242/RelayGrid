import { describe, expect, it } from "vitest";
import { clientAddress, normalizeAddress, proxyTrust, UNATTRIBUTED } from "@/server/client-address";
import { identityAdminFromEnv, LocalIdentityAdmin, SupabaseIdentityAdmin } from "@/server/adapters/identity-admin";
import { providerReadiness } from "@/server/services/provider-readiness";

const H = (o: Record<string, string>) => new Headers(o);

describe("B81 L19: deployment-aware client attribution", () => {
  it("requires an explicit proxy mode outside local/CI and refuses the spoofable mode there", () => {
    expect(proxyTrust({ APP_ENV: "local" })).toEqual({ kind: "first" });
    expect(proxyTrust({ APP_ENV: "ci" })).toEqual({ kind: "first" });
    expect(() => proxyTrust({ APP_ENV: "staging" })).toThrow(/TRUSTED_PROXY must be set/);
    expect(() => proxyTrust({})).toThrow(/TRUSTED_PROXY must be set/);   // an unset APP_ENV is not local
    expect(() => proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "first" })).toThrow(/local\/CI only/);
    expect(proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "vercel" })).toEqual({ kind: "vercel" });
    expect(proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "hops:2" })).toEqual({ kind: "hops", hops: 2 });
    expect(proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "none" })).toEqual({ kind: "none" });
    expect(() => proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "hops:0" })).toThrow(/not one of/);
    expect(() => proxyTrust({ APP_ENV: "staging", TRUSTED_PROXY: "cloudflare" })).toThrow(/not one of/);
  });

  it("vercel: uses the edge-set header and ignores a client-written x-forwarded-for", () => {
    const t = { kind: "vercel" } as const;
    expect(clientAddress(H({ "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "1.2.3.4" }), t)).toBe("203.0.113.7");
    expect(clientAddress(H({ "x-real-ip": "203.0.113.8" }), t)).toBe("203.0.113.8");
  });

  it("hops:N takes the Nth entry from the right, so a spoofed prefix buys nothing", () => {
    const t = { kind: "hops", hops: 2 } as const;
    // client spoofs 9.9.9.9; the first trusted proxy appends the real peer 198.51.100.4, the second appends the first proxy
    expect(clientAddress(H({ "x-forwarded-for": "9.9.9.9, 198.51.100.4, 10.0.0.2" }), t)).toBe("198.51.100.4");
    expect(clientAddress(H({ "x-forwarded-for": "198.51.100.4, 10.0.0.2" }), t)).toBe("198.51.100.4");
    expect(clientAddress(H({ "x-forwarded-for": "10.0.0.2" }), t)).toBe(UNATTRIBUTED);   // bypassed a proxy
    expect(clientAddress(H({}), t)).toBe(UNATTRIBUTED);
  });

  it("none: headers are client-controlled, so every request shares one bucket", () => {
    expect(clientAddress(H({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" }), { kind: "none" })).toBe(UNATTRIBUTED);
  });

  it("first (local/CI): the pre-B81 behaviour", () => {
    expect(clientAddress(H({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" }), { kind: "first" })).toBe("1.2.3.4");
  });

  it("normalizes addresses: ports, brackets, IPv4-mapped IPv6, IPv6 by /64, garbage refused", () => {
    expect(normalizeAddress("203.0.113.7:51234")).toBe("203.0.113.7");
    expect(normalizeAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeAddress("[2001:db8:abcd:12::1]:443")).toBe("2001:0db8:abcd:0012::/64");
    expect(normalizeAddress("2001:db8:abcd:12:ffff:1:2:3")).toBe("2001:0db8:abcd:0012::/64");   // same /64, same bucket
    expect(normalizeAddress("2001:db8::1")).toBe("2001:0db8:0000:0000::/64");
    expect(normalizeAddress("not-an-ip")).toBeNull();
    expect(normalizeAddress("<script>")).toBeNull();
    expect(normalizeAddress("")).toBeNull();
    expect(clientAddress(H({ "x-forwarded-for": "evil-header" }), { kind: "first" })).toBe(UNATTRIBUTED);
  });
});

describe("B81 L20: identity-provider deletion adapter", () => {
  it("selects the local adapter in local auth mode and the provider adapter in hosted mode", () => {
    expect(identityAdminFromEnv({ AUTH_MODE: "local" })).toBeInstanceOf(LocalIdentityAdmin);
    expect(identityAdminFromEnv({ AUTH_MODE: "supabase", SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" })).toBeInstanceOf(SupabaseIdentityAdmin);
    expect(() => identityAdminFromEnv({ AUTH_MODE: "supabase" })).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() => identityAdminFromEnv({})).toThrow(/\(unset\)/);
  });

  it("calls the admin API with a soft delete and the server-only key, mapping 404 and refusing on errors without echoing the body", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const respond = (status: number, body = "{}") => async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! }); return new Response(body, { status });
    };
    const id = "00000000-0000-0000-0000-0000000000d9";
    const ok = new SupabaseIdentityAdmin("https://ref.supabase.co/", "service-key", respond(200) as typeof fetch);
    expect(await ok.deleteUser(id)).toBe("provider account soft-deleted");
    expect(calls[0]!.url).toBe(`https://ref.supabase.co/auth/v1/admin/users/${id}`);
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ should_soft_delete: true });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer service-key");
    expect(await new SupabaseIdentityAdmin("https://ref.supabase.co", "k", respond(404) as typeof fetch).deleteUser(id)).toMatch(/already deleted/);
    const err = new SupabaseIdentityAdmin("https://ref.supabase.co", "k", respond(500, '{"msg":"user erase.me@example.test"}') as typeof fetch);
    await expect(err.deleteUser(id)).rejects.toThrow(/^identity provider refused deletion \(500\)$/);
    await expect(ok.deleteUser("../../admin")).rejects.toThrow(/invalid user id/);
    const down = new SupabaseIdentityAdmin("https://ref.supabase.co", "k", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch);
    await expect(down.deleteUser(id)).rejects.toThrow(/unreachable/);
  });
});

describe("B81 provider readiness", () => {
  const ADAPTERS = ["supabase_auth", "storage", "routing", "geocoding", "payments", "payouts", "screening", "email", "sms", "ai", "accounting", "request_attribution"];

  it("tracks every adapter independently and never claims hosted verification", () => {
    const rows = providerReadiness({ APP_ENV: "local" });
    expect(rows.map((r) => r.adapter)).toEqual(ADAPTERS);
    for (const r of rows) expect(r.status).not.toMatch(/VERIFIED/);
    const by = Object.fromEntries(rows.map((r) => [r.adapter, r]));
    expect(by.supabase_auth!.status).toBe("LOCAL_ONLY");
    expect(by.payments!.status).toBe("SIMULATED");
    expect(by.screening!.blocker).toBe("BLK-004");
    expect(by.email!.status).toBe("CAPTURE_ONLY");
    expect(by.accounting!.status).toBe("NOT_INTEGRATED");
    expect(by.routing!.detail).toMatch(/APPROXIMATE/);
  });

  it("hosted configuration: complete config is only CONFIGURED_UNVERIFIED, incomplete is MISSING_CONFIG, and no value is echoed", () => {
    const secret = "s".repeat(40);
    const full = providerReadiness({ APP_ENV: "staging", AUTH_MODE: "supabase", SUPABASE_URL: "https://npyzastyanbwxptoutek.supabase.co", SUPABASE_ANON_KEY: "anon-value",
      SUPABASE_JWT_SECRET: secret, AUTH_SITE_URL: "https://staging.example.test", SUPABASE_EXPECTED_REF: "npyzastyanbwxptoutek",
      EVIDENCE_BACKEND: "supabase", SUPABASE_SERVICE_ROLE_KEY: "service-value", EVIDENCE_BUCKET: "evidence", TRUSTED_PROXY: "vercel", RATE_LIMIT_SALT: secret });
    const by = Object.fromEntries(full.map((r) => [r.adapter, r]));
    expect(by.supabase_auth!.status).toBe("CONFIGURED_UNVERIFIED");
    expect(by.storage!.status).toBe("CONFIGURED_UNVERIFIED");
    expect(by.request_attribution!.status).toBe("CONFIGURED_UNVERIFIED");
    const text = JSON.stringify(full);
    for (const v of [secret, "anon-value", "service-value"]) expect(text).not.toContain(v);
    const partial = Object.fromEntries(providerReadiness({ APP_ENV: "staging", AUTH_MODE: "supabase", EVIDENCE_BACKEND: "supabase" }).map((r) => [r.adapter, r]));
    expect(partial.supabase_auth!.status).toBe("MISSING_CONFIG");
    expect(partial.storage!.missing).toEqual(["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "EVIDENCE_BUCKET"]);
    expect(partial.request_attribution!.status).toBe("MISSING_CONFIG");
  });
});
