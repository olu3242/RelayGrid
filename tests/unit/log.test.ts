import { describe, expect, it } from "vitest";
import { correlationId, logLine, redact } from "@/server/log";

describe("B33 structured logs", () => {
  it("writes one JSON object per line with level, message and fields", () => {
    const out: string[] = [];
    logLine("info", "route planned", { correlation_id: "abc12345", routes: 2 }, (s) => out.push(s));
    const o = JSON.parse(out[0]!);
    expect(o).toMatchObject({ level: "info", msg: "route planned", correlation_id: "abc12345", routes: 2 });
    expect(Date.parse(o.at)).not.toBeNaN();
  });
  it("redacts secrets and PII by key, at depth", () => {
    expect(redact({ password: "x", nested: { access_token: "t", recipient_phone: "+1 210", ok: 1 }, list: [{ email: "a@b" }] }))
      .toEqual({ password: "[redacted]", nested: { access_token: "[redacted]", recipient_phone: "[redacted]", ok: 1 }, list: [{ email: "[redacted]" }] });
  });
  it("accepts a well-formed incoming correlation id and replaces anything else", () => {
    expect(correlationId("req-12345678")).toBe("req-12345678");
    expect(correlationId("bad id\nwith newline")).toMatch(/^[0-9a-f-]{36}$/);
    expect(correlationId(null)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
