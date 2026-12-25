import { afterAll, describe, expect, it } from "vitest";
import { closePool } from "@/server/db";
import { clientAddress, enforce, hit, rateSubject, RateLimitedError } from "@/server/rate-limit";

// B41 against the seeded database: shared fixed windows, hashed subjects, a readable refusal.
afterAll(closePool);

describe("B41 rate limits", () => {
  it("subjects are salted SHA-256 digests, never raw values", () => {
    const s = rateSubject("signin_account", " Owner@Example.test ");
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(s).toBe(rateSubject("signin_account", "owner@example.test"));              // normalized
    expect(s).not.toBe(rateSubject("recovery_account", "owner@example.test"));        // scoped
    expect(rateSubject("signin_ip", "x", "salt-a")).not.toBe(rateSubject("signin_ip", "x", "salt-b"));
  });

  it("client address: first X-Forwarded-For entry, then X-Real-IP, then one shared bucket", () => {
    expect(clientAddress(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }))).toBe("203.0.113.7");
    expect(clientAddress(new Headers({ "x-real-ip": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(clientAddress(new Headers())).toBe("unknown-client");
  });

  it("the sign-in account limit refuses the 9th attempt in the window with a retry time", async () => {
    const email = `limit-${Date.now()}@example.test`;
    for (let i = 0; i < 8; i++) expect((await hit("signin_account", email)).allowed).toBe(true);
    const e = await enforce(["signin_account", email]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RateLimitedError);
    expect((e as RateLimitedError).retryAfterSeconds).toBeGreaterThan(0);
    expect((e as RateLimitedError).message).toMatch(/Too many attempts\. Try again in/);
    await expect(enforce(["signin_account", `other-${email}`])).resolves.toBeUndefined();
  });

  it("concurrent hits are counted exactly (atomic upsert)", async () => {
    const who = `burst-${Date.now()}`;
    const rs = await Promise.all(Array.from({ length: 30 }, () => hit("coverage_ip", who)));
    expect(rs.filter((r) => r.allowed).length).toBe(30);
    expect(Math.min(...rs.map((r) => r.remaining))).toBe(30);                        // 60 − 30, no lost updates
  });
});
