import { afterAll, describe, expect, it, vi } from "vitest";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { withCorrelation } from "@/server/context";
import { logLine } from "@/server/log";
import { claimEvents, handleClaimed, handlers, type OutboxEvent } from "@/server/worker";

/**
 * B39 correlation, end to end inside the server: a request's id reaches the database (order events, outbox, audit),
 * the worker re-establishes it for downstream work, and log lines carry it. The request-header path is exercised with a
 * mocked `next/headers`; the proxy's assignment and echo of the header is covered by E2E (wave-e-reliability).
 */
const HEADER_CID = "3d9b2f10-6c7a-4e21-8b5f-a1b2c3d4e5f6";
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-correlation-id": HEADER_CID }) }));

const U = { alamo: "00000000-0000-0000-0000-0000000000a2", ops: "00000000-0000-0000-0000-0000000000f2" };
const ALAMO = "10000000-0000-0000-0000-00000000000a";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const svc = <T>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));
const body = (ref: string) => JSON.stringify({ pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78205", pickup_lat: 29.4241, pickup_lng: -98.4936,
  dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: 29.465, dropoff_lng: -98.46,
  recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: ref });
const create = (ref: string) => as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, body(ref), `idem-${ref}`])).then((r) => r[0]!.id);
const cancelled: string[] = [];

afterAll(async () => {
  for (const id of cancelled) await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'B39 cleanup')", [id])).catch(() => {});
  await closePool();
});

describe("B39 request correlation", () => {
  const CID = "0f8e7d6c-5b4a-4392-8170-fedcba987654";

  it("an explicit scope sets app.correlation_id in every transaction it starts", async () => {
    const seen = await withCorrelation(CID, async () => [
      (await as(U.alamo)((q) => q<{ c: string }>("select current_setting('app.correlation_id', true) c")))[0]!.c,
      (await withService(null, (q) => q<{ c: string }>("select current_setting('app.correlation_id', true) c")))[0]!.c,
    ]);
    expect(seen).toEqual([CID, CID]);
    const outside = (await as(U.alamo)((q) => q<{ c: string | null }>("select nullif(current_setting('app.correlation_id', true), '') c")))[0]!.c;
    expect(outside).toBeNull();                                             // transaction-local: nothing leaks to the next unit of work
  });

  it("the order history and its outbox events carry the id", async () => {
    const id = await withCorrelation(CID, () => create("B39-ORDER"));
    cancelled.push(id);
    const ev = await svc<{ c: string }>("select correlation_id::text c from public.order_events where order_id = $1", [id]);
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((e) => e.c === CID)).toBe(true);
  });

  it("inside a request (no explicit scope) the x-correlation-id header is used", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    try {
      const id = await create("B39-HEADER");
      cancelled.push(id);
      const ev = await svc<{ c: string }>("select correlation_id::text c from public.order_events where order_id = $1", [id]);
      expect(ev.map((e) => e.c)).toContain(HEADER_CID);
    } finally {
      delete process.env.NEXT_RUNTIME;
    }
  });

  it("the worker re-establishes each event's id for its handler", async () => {
    const id = await withCorrelation(CID, () => create("B39-WORKER"));
    cancelled.push(id);
    const seen: { topic: string; aggregate: string | null; cid: string }[] = [];
    const original = handlers["order.created"];
    handlers["order.created"] = async (q: Q, e: OutboxEvent) => {
      seen.push({ topic: e.topic, aggregate: e.aggregate_id, cid: (await q<{ c: string }>("select current_setting('app.correlation_id', true) c"))[0]!.c });
      return original ? original(q, e) : "recorded";
    };
    try {
      for (let i = 0; i < 10 && !seen.some((s) => s.aggregate === id); i++) await handleClaimed(await claimEvents(50));
    } finally {
      if (original) handlers["order.created"] = original; else delete handlers["order.created"];
    }
    expect(seen.find((s) => s.aggregate === id)?.cid).toBe(CID);
  });

  it("log lines inside a scope carry the id (explicit fields still win)", async () => {
    const out: string[] = [];
    await withCorrelation(CID, async () => { logLine("info", "scoped", {}, (s) => out.push(s)); logLine("info", "explicit", { correlation_id: "req-override-01" }, (s) => out.push(s)); });
    logLine("info", "unscoped", {}, (s) => out.push(s));
    const [a, b, c] = out.map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(a!.correlation_id).toBe(CID);
    expect(b!.correlation_id).toBe("req-override-01");
    expect(c!.correlation_id).toBeUndefined();
  });
});
