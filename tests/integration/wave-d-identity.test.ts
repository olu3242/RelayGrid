import { afterAll, describe, expect, it } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { closePool, withService, withUser } from "@/server/db";
import { SupabaseAuthClient, type SupabaseAuthConfig } from "@/server/adapters/supabase-auth";
import { COOKIES, HostedIdentity, readSession, type IdentityDeps, type Jar } from "@/server/services/identity";

// G21–G23: hosted identity lifecycle through the real adapter + real DB session gate, against an in-memory GoTrue
// double (no network, no hosted project). Hosted verification against Supabase itself remains BLOCKED_EXTERNAL (BLK-001).
const SECRET = "s".repeat(40), SESSION_SECRET = process.env.SESSION_SECRET!;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (p: object) => { const h = b64({ alg: "HS256", typ: "JWT" }), b = b64(p); return `${h}.${b}.${createHmac("sha256", SECRET).update(`${h}.${b}`).digest("base64url")}`; };
const U = { ops: { id: "00000000-0000-0000-0000-0000000000f2", email: "ops@relaygrid.test" }, customer: { id: "00000000-0000-0000-0000-0000000000c1", email: "customer@example.test" },
  merchant: { id: "00000000-0000-0000-0000-0000000000b1", email: "owner@pearl-bakery.test" } };

/** Minimal GoTrue double: password grant, refresh rotation, logout revocation, TOTP factors, token_hash verification. */
function fakeGoTrue() {
  const users = new Map(Object.values(U).map((u) => [u.email, { ...u, password: "correct horse battery" }]));
  const refresh = new Map<string, { id: string; email: string; aal: string }>(), otps = new Map<string, { id: string; email: string }>();
  const factors = new Map<string, string>(); const challenges = new Set<string>(), verified = new Set<string>(); const log: string[] = [];
  const session = (u: { id: string; email: string }, aal = "aal1") => {
    const rt = randomUUID(); refresh.set(rt, { ...u, aal });
    return { access_token: jwt({ sub: u.id, email: u.email, aud: "authenticated", role: "authenticated", aal, exp: Math.floor(Date.now() / 1000) + 3600 }), refresh_token: rt, expires_in: 3600, user: u };
  };
  const who = (init?: RequestInit) => {
    const t = String((init?.headers as Record<string, string>).authorization ?? "").replace("Bearer ", "");
    return JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; email: string };
  };
  const json = (status: number, body: object) => new Response(JSON.stringify(body), { status });
  const impl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url)), path = u.pathname.replace("/auth/v1", ""), body = init?.body ? JSON.parse(String(init.body)) : {};
    log.push(`${init?.method} ${path}${u.search}`);
    if (path === "/token" && u.searchParams.get("grant_type") === "password") {
      const x = users.get(body.email); return x && x.password === body.password ? json(200, session(x)) : json(400, { error_code: "invalid_credentials" });
    }
    if (path === "/token") { const r = refresh.get(body.refresh_token); refresh.delete(body.refresh_token); return r ? json(200, session(r, r.aal)) : json(400, { error_code: "invalid_grant" }); }
    if (path === "/logout") { const w = who(init); for (const [k, v] of refresh) if (v.id === w.sub) refresh.delete(k); return json(204, {}); }
    if (path === "/verify") { const o = otps.get(body.token_hash); otps.delete(body.token_hash); return o ? json(200, session(o)) : json(403, { error_code: "otp_expired" }); }
    if (path === "/user" && init?.method === "PUT") { const w = who(init); users.get(w.email)!.password = body.password; return json(200, { id: w.sub }); }
    if (path === "/user") { const w = who(init); return json(200, { id: w.sub, email: w.email, factors: [...factors].filter(([, u]) => u === w.sub).map(([id]) => ({ id, factor_type: "totp", status: verified.has(id) ? "verified" : "unverified" })) }); }
    if (init?.method === "DELETE" && path.startsWith("/factors/")) { factors.delete(path.slice(9)); return json(200, {}); }
    if (path === "/factors") { const id = randomUUID(); factors.set(id, who(init).sub); return json(200, { id, type: "totp", totp: { qr_code: "data:image/svg+xml;base64,AA", secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://x" } }); }
    const m = path.match(/^\/factors\/([^/]+)\/(challenge|verify)$/);
    if (m && m[2] === "challenge") { const id = randomUUID(); challenges.add(id); return json(200, { id, expires_at: 0 }); }
    if (m && m[2] === "verify") {
      const w = who(init), ok = factors.get(m[1]!) === w.sub && challenges.delete(body.challenge_id) && body.code === "246810"; if (ok) verified.add(m[1]!);
      return ok ? json(200, session({ id: w.sub, email: w.email }, "aal2")) : json(422, { error_code: "mfa_verification_failed" });
    }
    return json(404, {});
  };
  return { impl: impl as typeof fetch, otps, log, refresh, factors };
}

function jar(): Jar & { m: Map<string, string> } {
  const m = new Map<string, string>();
  return { m, get: (n) => m.get(n), set: (n, v) => void m.set(n, v), delete: (n) => void m.delete(n) };
}
const deps: IdentityDeps = { secret: SESSION_SECRET, asUser: (c, fn) => withUser({ sub: c.sub, email: c.email, aal: c.aal }, fn), asService: (fn) => withService(null, fn) };
const cfg: SupabaseAuthConfig = { url: "https://example.supabase.co", anonKey: "anon", siteUrl: "https://app.example.test", jwtSecret: SECRET };
const events = async (user: string) => (await withService(null, (q) => q<{ event: string; aal: string | null; detail: Record<string, unknown> }>(
  "select event, aal, detail from public.identity_events where user_id = $1 and provider = 'supabase' order by id", [user]))).map((e) => e.event);
/** Owner-level fixture connection (stands in for an operator console action; the RPC paths are covered in tests/db). */
async function owner<T>(fn: (c: pg.Client) => Promise<T>) { const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); try { return await fn(c); } finally { await c.end(); } }

afterAll(closePool);

describe("G21 hosted authentication adapter contract", () => {
  it("signs in, verifies the provider token, rotates on refresh and revokes on sign-out", async () => {
    const g = fakeGoTrue(), id = new HostedIdentity(cfg, new SupabaseAuthClient(cfg, g.impl), deps), j = jar();
    await expect(id.signIn(j, U.merchant.email, "wrong")).rejects.toThrow("Email or password is incorrect.");
    expect(j.m.size).toBe(0);
    const { claims } = await id.signIn(j, U.merchant.email, "correct horse battery");
    expect(claims).toMatchObject({ sub: U.merchant.id, mode: "supabase", aal: "aal1" });
    expect(readSession(j, SESSION_SECRET, "supabase")?.sub).toBe(U.merchant.id);
    expect(readSession(j, SESSION_SECRET, "local")).toBeNull();                              // a hosted session is never read as local
    const rt1 = j.get(COOKIES.refresh);
    await id.refresh(j);
    expect(j.get(COOKIES.refresh)).not.toBe(rt1);
    expect(g.refresh.has(rt1!)).toBe(false);                                                    // rotation consumed the old token
    await id.signOut(j);
    expect(j.m.size).toBe(0);
    expect([...g.refresh.values()].some((r) => r.id === U.merchant.id)).toBe(false);          // provider revoked the refresh tokens
    expect(g.log).toContain("POST /logout?scope=local");
    expect(await events(U.merchant.id)).toEqual(expect.arrayContaining(["sign_in", "session_refreshed", "sign_out"]));
  });
});

describe("G22 MFA enrollment and privileged action challenge", () => {
  it("aal1 ops session is refused privileged commands; after TOTP verification the session is aal2 and allowed", async () => {
    const g = fakeGoTrue(), id = new HostedIdentity(cfg, new SupabaseAuthClient(cfg, g.impl), deps), j = jar();
    const first = await id.signIn(j, U.ops.email, "correct horse battery");
    expect(first.gate).toMatchObject({ allowed: true, privileged: true });
    const privileged = (aal: "aal1" | "aal2") => owner(async (c) => {
      await c.query("begin");
      try {
        await c.query("update app_private.settings set value = 'true' where key = 'enforce_mfa_for_privileged'");   // rolled back below
        await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [JSON.stringify({ sub: U.ops.id, role: "authenticated", aal }), U.ops.id]);
        await c.query("set local role authenticated");
        await c.query("select app_private.assert_privileged_session()");
        return "allowed";
      } catch (e) { return (e as Error).message; } finally { await c.query("rollback"); }
    });
    expect(await privileged(first.claims.aal)).toMatch(/aal2\) required/);
    const abandoned = await id.enrollTotp(j), f = await id.enrollTotp(j);
    expect([...g.factors.keys()]).toEqual([f.id]); expect(f.id).not.toBe(abandoned.id);             // starting again replaces a set-up that was never finished
    await expect(id.verifyTotp(j, f.id, "000000")).rejects.toThrow("That code was not accepted.");
    const up = await id.verifyTotp(j, f.id, "246810");
    expect(up.claims.aal).toBe("aal2");
    expect(readSession(j, SESSION_SECRET, "supabase")?.aal).toBe("aal2");
    expect(await privileged(up.claims.aal)).toBe("allowed");
    await id.enrollTotp(j); expect([...g.factors.keys()]).toContain(f.id);                          // one that works is never removed
    expect(await events(U.ops.id)).toEqual(expect.arrayContaining(["sign_in", "mfa_enrolled", "mfa_failed", "mfa_verified"]));
    await id.signOut(j);
  });
});

describe("G23 invitation, suspension and session gate", () => {
  it("invitation link holds a session only through the provider, then sets a password", async () => {
    const g = fakeGoTrue(), id = new HostedIdentity(cfg, new SupabaseAuthClient(cfg, g.impl), deps), j = jar();
    g.otps.set("invite_hash_0001", U.customer);
    await id.confirm(j, "invite_hash_0001", "invite");
    await expect(id.setPassword(j, "short")).rejects.toThrow(/12 characters/);
    await id.setPassword(j, "a much longer passphrase");
    await expect(id.confirm(jar(), "invite_hash_0001", "invite")).rejects.toThrow(/expired/);   // single use
    expect(await events(U.customer.id)).toEqual(expect.arrayContaining(["invite_accepted", "password_changed"]));
    await id.signOut(j);
  });
  it("a suspended account never receives a session, on sign-in or on refresh, whatever the provider says", async () => {
    const g = fakeGoTrue(), id = new HostedIdentity(cfg, new SupabaseAuthClient(cfg, g.impl), deps), j = jar();
    await id.signIn(j, U.customer.email, "correct horse battery");
    await owner((c) => c.query("update public.profiles set account_status = 'suspended', suspended_reason = 'G23 synthetic' where id = $1", [U.customer.id]));
    try {
      await expect(id.refresh(j)).rejects.toThrow(/suspended/);
      expect(j.m.size).toBe(0);                                                                 // cookies cleared on refusal
      await expect(id.signIn(jar(), U.customer.email, "correct horse battery")).rejects.toThrow(/suspended/);
      expect((await events(U.customer.id)).filter((e) => e === "sign_in_refused").length).toBeGreaterThanOrEqual(2);
    } finally {
      await owner((c) => c.query("update public.profiles set account_status = 'active', suspended_reason = null where id = $1", [U.customer.id]));
    }
    await expect(id.signIn(jar(), U.customer.email, "correct horse battery")).resolves.toBeTruthy();   // reactivation restores access
  });
  it("identity history refuses credentials and cannot be written or rewritten from a user session", async () => {
    await expect(withService(null, (q) => q("select public.record_identity_event($1, 'sign_in', 'supabase', 'aal1', $2)", [U.ops.id, JSON.stringify({ refresh_token: "x" })])))
      .rejects.toThrow(/must not contain credentials/);
    await expect(withUser({ sub: U.ops.id }, (q) => q("select public.record_identity_event($1, 'sign_in', 'supabase')", [U.ops.id]))).rejects.toThrow(/permission denied/);
    await expect(withService(null, (q) => q("update public.identity_events set event = 'sign_out'"))).rejects.toThrow(/append-only/);
  });
});
