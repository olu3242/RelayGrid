import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { canMove, PAYMENT_TRANSITIONS, PAYOUT_TRANSITIONS, signWebhook, SimulatedPaymentProvider, SimulatedScreeningProvider, verifyWebhook } from "@/server/adapters/payments";

const migration = readFileSync(`supabase/migrations/${readdirSync("supabase/migrations").find((f) => f.includes("b23_b31_adapters"))}`, "utf8");
const dbPairs = (table: string) => {
  const block = migration.slice(migration.indexOf(`insert into app_private.${table} values`)).split(";")[0]!;
  return [...block.matchAll(/\('([A-Z_]+)','([A-Z_]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`).sort();
};
const tsPairs = (t: Record<string, string[]>) => Object.entries(t).flatMap(([f, tos]) => tos.map((x) => `${f}>${x}`)).sort();

describe("B28 lifecycle parity with the database", () => {
  it("payment and payout state machines match the migration exactly", () => {
    expect(tsPairs(PAYMENT_TRANSITIONS)).toEqual(dbPairs("payment_transitions"));
    expect(tsPairs(PAYOUT_TRANSITIONS)).toEqual(dbPairs("payout_transitions"));
    expect(canMove(PAYMENT_TRANSITIONS, "CAPTURED", "AUTHORIZED")).toBe(false);
    expect(canMove(PAYOUT_TRANSITIONS, "HELD", "APPROVED")).toBe(false);
  });
});

describe("B28 webhook signatures", () => {
  const secret = "whsec_test_" + "x".repeat(24), body = JSON.stringify({ id: "evt_1", type: "payment.captured" }), now = Date.UTC(2026, 11, 15);
  it("accepts a valid signature and rejects tampering, staleness, malformed headers and a missing secret", () => {
    const h = signWebhook(body, secret, now);
    expect(verifyWebhook(body, h, secret, now + 10_000)).toEqual({ ok: true });
    expect(verifyWebhook(body.replace("captured", "refunded"), h, secret, now)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyWebhook(body, h, secret, now + 301_000)).toEqual({ ok: false, reason: "stale" });
    expect(verifyWebhook(body, "v1=abc", secret, now)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyWebhook(body, h, undefined, now)).toEqual({ ok: false, reason: "missing_secret" });
  });
});

describe("B28 simulated providers", () => {
  it("emit deterministic event ids so replays are recognized", () => {
    const p = new SimulatedPaymentProvider();
    expect(p.capture("i-1", 100).id).toBe(p.capture("i-1", 100).id);
    expect(p.refund("i-1", 50, 1, false).to).toBe("PARTIALLY_REFUNDED");
    expect(p.authorize("i-2", 100, { decline: true }).to).toBe("FAILED");
  });
  it("screening results are always labelled simulated", () => {
    const r = new SimulatedScreeningProvider().result("c-1", { today: new Date("2026-12-15") });
    expect(r.result).toBe("SIMULATED_CLEAR"); expect(r.expiresOn).toBe("2027-12-15"); expect(r.note).toMatch(/not a real background check/);
  });
});
