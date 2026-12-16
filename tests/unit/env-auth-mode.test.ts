import { afterEach, describe, expect, it, vi } from "vitest";

// B22: environment selection fails closed. Hosted mode without configuration refuses to start; local sign-in is
// refused outside local/CI; production is NO-GO.
const base = { DATABASE_URL: "postgres://x", SESSION_SECRET: "k".repeat(40) };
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
    await expect(load({ AUTH_MODE: "supabase", APP_ENV: "staging", SUPABASE_URL: "https://abc.supabase.co", SUPABASE_ANON_KEY: "anon",
      AUTH_SITE_URL: "https://staging.example.test", SUPABASE_JWT_SECRET: "j".repeat(40), TRUSTED_PROXY: "vercel", RATE_LIMIT_SALT: "r".repeat(40) }))
      .resolves.toMatchObject({ AUTH_MODE: "supabase" });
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
});
