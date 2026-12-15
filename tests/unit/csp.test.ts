import { describe, expect, it } from "vitest";
import { buildCsp } from "@/server/csp";

describe("B42 content security policy", () => {
  const prod = buildCsp("abc123", false, true);
  it("scripts need the request nonce; no eval or inline handlers in production", () => {
    expect(prod).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(prod).not.toContain("unsafe-eval");
    expect(prod).not.toMatch(/script-src[^;]*unsafe-inline/);
  });
  it("no framing, no plugins, no foreign form targets, https upgrade when hosted", () => {
    for (const d of ["frame-ancestors 'none'", "object-src 'none'", "form-action 'self'", "base-uri 'self'", "upgrade-insecure-requests"]) expect(prod).toContain(d);
  });
  it("local http runs do not upgrade; development allows eval for the dev overlay only", () => {
    expect(buildCsp("n", false, false)).not.toContain("upgrade-insecure-requests");
    expect(buildCsp("n", true, false)).toContain("'unsafe-eval'");
  });
});
