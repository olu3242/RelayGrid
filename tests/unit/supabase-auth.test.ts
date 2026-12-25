import { describe, expect, it } from "vitest";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { AuthConfigError, AuthError, SupabaseAuthClient, supabaseAuthConfig, verifyAccessToken } from "@/server/adapters/supabase-auth";

// G21 (contract): hosted auth adapter configuration, token verification and REST mapping, with no network.
const SECRET = "x".repeat(40);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const claims = { sub: "00000000-0000-0000-0000-0000000000f2", email: "ops@relaygrid.test", aud: "authenticated", role: "authenticated", exp: now + 3600, aal: "aal1" };
export function hs256(payload: object, secret = SECRET) {
  const h = b64({ alg: "HS256", typ: "JWT" }), p = b64(payload);
  return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
}
const full = { SUPABASE_URL: "https://npyzastyanbwxptoutek.supabase.co", SUPABASE_ANON_KEY: "anon", AUTH_SITE_URL: "https://app.example.test", SUPABASE_JWT_SECRET: SECRET };

describe("hosted auth configuration fails closed", () => {
  it("names every missing variable and never mentions a local fallback as active", () => {
    expect(() => supabaseAuthConfig({})).toThrow(AuthConfigError);
    expect(() => supabaseAuthConfig({})).toThrow(/SUPABASE_URL, SUPABASE_ANON_KEY, AUTH_SITE_URL, SUPABASE_JWT_SECRET or SUPABASE_JWKS.*not used as a fallback/);
  });
  it("rejects plain http, short secrets, bad JWKS and the wrong project reference", () => {
    expect(() => supabaseAuthConfig({ ...full, SUPABASE_URL: "http://evil.example" })).toThrow(/https/);
    expect(() => supabaseAuthConfig({ ...full, SUPABASE_JWT_SECRET: "short" })).toThrow(/too short/);
    expect(() => supabaseAuthConfig({ ...full, SUPABASE_JWT_SECRET: undefined, SUPABASE_JWKS: "nope" })).toThrow(/JWKS/);
    expect(() => supabaseAuthConfig({ ...full, SUPABASE_EXPECTED_REF: "otherproject" })).toThrow(/expected project reference/);
    expect(supabaseAuthConfig({ ...full, SUPABASE_EXPECTED_REF: "npyzastyanbwxptoutek" }).url).toBe("https://npyzastyanbwxptoutek.supabase.co");
  });
});

describe("access token verification", () => {
  it("accepts a valid HS256 token and keeps the assurance level", () => {
    expect(verifyAccessToken(hs256({ ...claims, aal: "aal2" }), { jwtSecret: SECRET })).toMatchObject({ sub: claims.sub, aal: "aal2" });
  });
  it("rejects tampering, the wrong secret, expiry, wrong audience/role and alg=none", () => {
    const t = hs256(claims), [h, , s] = t.split(".");
    expect(() => verifyAccessToken(`${h}.${b64({ ...claims, sub: "00000000-0000-0000-0000-0000000000f1" })}.${s}`, { jwtSecret: SECRET })).toThrow(/signature/);
    expect(() => verifyAccessToken(hs256(claims, "y".repeat(40)), { jwtSecret: SECRET })).toThrow(/signature/);
    expect(() => verifyAccessToken(hs256({ ...claims, exp: now - 1 }), { jwtSecret: SECRET })).toThrow(/expired/);
    expect(() => verifyAccessToken(hs256({ ...claims, aud: "other" }), { jwtSecret: SECRET })).toThrow(/audience/);
    expect(() => verifyAccessToken(hs256({ ...claims, role: "service_role" }), { jwtSecret: SECRET })).toThrow(/claims invalid/);
    expect(() => verifyAccessToken(`${b64({ alg: "none" })}.${b64(claims)}.`, { jwtSecret: SECRET })).toThrow(/unsupported/);
  });
  it("verifies ES256 tokens against the project JWKS by kid", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256" };
    const h = b64({ alg: "ES256", kid: "k1", typ: "JWT" }), p = b64(claims);
    const sig = sign("sha256", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    expect(verifyAccessToken(`${h}.${p}.${sig}`, { jwks: [jwk] }).email).toBe(claims.email);
    expect(() => verifyAccessToken(`${b64({ alg: "ES256", kid: "k2" })}.${p}.${sig}`, { jwks: [jwk] })).toThrow(/unknown signing key/);
  });
});

describe("GoTrue REST contract", () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: object) => async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} }); return new Response(JSON.stringify(body), { status });
  };
  const cfg = { url: "https://p.supabase.co", anonKey: "anon-key", siteUrl: "https://app.example.test" };

  it("signs in with the anon key only and returns the provider session", async () => {
    const c = new SupabaseAuthClient(cfg, reply(200, { access_token: "a", refresh_token: "r", expires_in: 3600, user: { id: "u", email: "e@x.test" } }) as typeof fetch);
    await expect(c.signInWithPassword("e@x.test", "pw")).resolves.toMatchObject({ refresh_token: "r" });
    const last = calls.at(-1)!;
    expect(last.url).toBe("https://p.supabase.co/auth/v1/token?grant_type=password");
    expect((last.init.headers as Record<string, string>).apikey).toBe("anon-key");
    expect(JSON.stringify(last.init.headers)).not.toMatch(/service/i);
  });
  it("maps provider errors to stable messages without account enumeration", async () => {
    const c = (status: number, body: object) => new SupabaseAuthClient(cfg, reply(status, body) as typeof fetch);
    await expect(c(400, { error_code: "invalid_credentials", msg: "Invalid login credentials" }).signInWithPassword("a@x.test", "b")).rejects.toThrow("Email or password is incorrect.");
    await expect(c(400, { error_code: "user_banned" }).signInWithPassword("a@x.test", "b")).rejects.toThrow("suspended");
    await expect(c(429, {}).requestRecovery("a@x.test")).rejects.toThrow(/Too many attempts/);
    await expect(c(503, {}).refresh("r")).rejects.toMatchObject({ status: 503 });
  });
  it("reports an unreachable provider as unavailable (no silent success)", async () => {
    const c = new SupabaseAuthClient(cfg, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch);
    await expect(c.signInWithPassword("a@x.test", "b")).rejects.toMatchObject({ code: "provider_unavailable", status: 503 });
  });
  it("MFA verify refuses malformed codes before calling the provider and sends links back to this site", async () => {
    const c = new SupabaseAuthClient(cfg, reply(200, {}) as typeof fetch);
    const before = calls.length;
    expect(() => c.verifyFactor("at", "f", "ch", "12ab56")).toThrow(AuthError);
    expect(calls.length).toBe(before);
    await c.requestRecovery("a@x.test");
    expect(calls.at(-1)!.url).toBe(`https://p.supabase.co/auth/v1/recover?redirect_to=${encodeURIComponent("https://app.example.test/auth/confirm")}`);
  });
});
