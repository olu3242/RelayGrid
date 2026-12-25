import { afterEach, describe, expect, it, vi } from "vitest";

// B22: environment selection fails closed. Hosted mode without configuration refuses to start; local sign-in is
// refused outside local/CI; production is NO-GO.
const LOCAL_DB = "postgresql://postgres@localhost:5432/relaygrid";
const HOSTED_OK = { APP_ENV: "staging", AUTH_MODE: "supabase", DATABASE_URL: "postgresql://u:p@db.abc.supabase.co:5432/postgres?sslmode=verify-full",
  SUPABASE_URL: "https://abc.supabase.co", SUPABASE_ANON_KEY: "anon", AUTH_SITE_URL: "https://staging.example.test", SUPABASE_JWT_SECRET: "j".repeat(40),
  TRUSTED_PROXY: "vercel", RATE_LIMIT_SALT: "r".repeat(40), EVIDENCE_BACKEND: "supabase", EVIDENCE_BUCKET: "evidence", SUPABASE_SERVICE_ROLE_KEY: "service" };
const base = { DATABASE_URL: "postgres://x/d?sslmode=verify-full", SESSION_SECRET: "k".repeat(40) };
const load = async (extra: Record<string, string>) => {
  vi.resetModules();
  for (const [k, v] of Object.entries({ ...base, ...extra })) vi.stubEnv(k, v);
  return (await import("@/server/env")).env();
};
afterEach(() => vi.unstubAllEnvs());

describe("env() authentication mode", () => {
  it("hosted mode without Supabase configuration refuses to start (no local fallback)", async () => {
    for (const k of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "AUTH_SITE_URL", "SUPABASE_JWT_SECRET", "SUPABASE_JWKS"]) vi.stubEnv(k, "");
    await expect(load({ AUTH_MODE: "supabase", APP_ENV: "staging" })).rejects.toThrow(/Hosted authentication is not configured/);
  });
  it("hosted mode with configuration starts", async () => {
    await expect(load(HOSTED_OK)).resolves.toMatchObject({ AUTH_MODE: "supabase", DATABASE_POOL_MAX: 10 });
  });
  it("hosted mode never stores evidence on local disk", async () => {
    vi.stubEnv("EVIDENCE_BACKEND", undefined);
    const { EVIDENCE_BACKEND: _, ...unset } = HOSTED_OK; void _;
    await expect(load(unset)).rejects.toThrow(/EVIDENCE_BACKEND=supabase is required/);
    await expect(load({ ...HOSTED_OK, EVIDENCE_BACKEND: "local" })).rejects.toThrow(/EVIDENCE_BACKEND=supabase is required/);
    await expect(load({ ...HOSTED_OK, SUPABASE_SERVICE_ROLE_KEY: "", EVIDENCE_BUCKET: "" })).rejects.toThrow(/missing SUPABASE_SERVICE_ROLE_KEY, EVIDENCE_BUCKET/);
  });
  it("hosted mode requires verified database TLS and a sane pool size", async () => {
    await expect(load({ ...HOSTED_OK, DATABASE_URL: "postgresql://u:p@db.abc.supabase.co:5432/postgres" })).rejects.toThrow(/requires verified TLS/);
    await expect(load({ ...HOSTED_OK, DATABASE_POOL_MAX: "2" })).resolves.toMatchObject({ DATABASE_POOL_MAX: 2 });
    await expect(load({ ...HOSTED_OK, DATABASE_POOL_MAX: "" })).resolves.toMatchObject({ DATABASE_POOL_MAX: 10 });
    for (const v of ["0", "51", "2.5", "many"]) await expect(load({ ...HOSTED_OK, DATABASE_POOL_MAX: v }), v).rejects.toThrow(/DATABASE_POOL_MAX/);
  });
  it("B81 (L19): hosted mode refuses to start without a trusted-proxy mode or a real rate-limit salt", async () => {
    const hosted = { AUTH_MODE: "supabase", APP_ENV: "staging", SUPABASE_URL: "https://abc.supabase.co", SUPABASE_ANON_KEY: "anon",
      AUTH_SITE_URL: "https://staging.example.test", SUPABASE_JWT_SECRET: "j".repeat(40) };
    vi.stubEnv("TRUSTED_PROXY", ""); vi.stubEnv("RATE_LIMIT_SALT", "");
    await expect(load({ ...hosted, RATE_LIMIT_SALT: "r".repeat(40) })).rejects.toThrow(/TRUSTED_PROXY must be set/);
    await expect(load({ ...hosted, TRUSTED_PROXY: "first", RATE_LIMIT_SALT: "r".repeat(40) })).rejects.toThrow(/local\/CI only/);
    await expect(load({ ...hosted, TRUSTED_PROXY: "hops:1", RATE_LIMIT_SALT: "short" })).rejects.toThrow(/RATE_LIMIT_SALT/);
  });
  it("local synthetic sign-in is forbidden in staging, and production is NO-GO", async () => {
    await expect(load({ AUTH_MODE: "local", APP_ENV: "staging" })).rejects.toThrow(/forbidden outside local\/CI/);
    await expect(load({ AUTH_MODE: "supabase", APP_ENV: "production", SUPABASE_URL: "https://abc.supabase.co", SUPABASE_ANON_KEY: "a",
      AUTH_SITE_URL: "https://x.test", SUPABASE_JWT_SECRET: "j".repeat(40) })).rejects.toThrow(/NO-GO/);
  });
  it("a host that forgot APP_ENV or AUTH_MODE refuses to start instead of becoming a local install", async () => {
    vi.stubEnv("APP_ENV", undefined); vi.stubEnv("AUTH_MODE", undefined);
    await expect(load({ DATABASE_URL: LOCAL_DB })).rejects.toThrow(/AUTH_MODE is required[\s\S]*APP_ENV is required/);
    await expect(load({ DATABASE_URL: LOCAL_DB, AUTH_MODE: "local" })).rejects.toThrow(/APP_ENV is required/);
    vi.stubEnv("AUTH_MODE", undefined);
    await expect(load({ DATABASE_URL: LOCAL_DB, APP_ENV: "local" })).rejects.toThrow(/AUTH_MODE is required/);
    await expect(load({ DATABASE_URL: LOCAL_DB, APP_ENV: "local", AUTH_MODE: "" })).rejects.toThrow(/AUTH_MODE is required/);
  });
  it("local sign-in works only against a database on this machine", async () => {
    vi.stubEnv("PGHOST", undefined);
    for (const url of [LOCAL_DB, "postgresql://u@127.0.0.1:5432/d", "postgresql://u@[::1]/d", "postgresql://u@localhost/d?host=/tmp/x&port=55433"])
      await expect(load({ APP_ENV: "local", AUTH_MODE: "local", DATABASE_URL: url }), url).resolves.toMatchObject({ AUTH_MODE: "local" });
    for (const url of ["postgresql://u:p@db.abc.supabase.co:5432/postgres", "postgresql://u@localhost/d?host=db.abc.supabase.co", "postgresql://u@127.evil.test/d",
      "postgresql://u@localhost.evil.test/d", "postgresql://u@10.0.0.5/d"])
      for (const APP_ENV of ["local", "ci"])
        await expect(load({ APP_ENV, AUTH_MODE: "local", DATABASE_URL: url }), url).rejects.toThrow(/requires a database on this machine/);
    vi.stubEnv("PGHOST", "db.abc.supabase.co");
    await expect(load({ APP_ENV: "local", AUTH_MODE: "local", DATABASE_URL: "postgresql:///d" })).rejects.toThrow(/requires a database on this machine/);
  });
});
