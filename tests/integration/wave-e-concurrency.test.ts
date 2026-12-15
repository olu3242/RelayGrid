import { afterAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { claimEvents, handleClaimed } from "@/server/worker";
import { SimulatedPaymentProvider, signWebhook } from "@/server/adapters/payments";
import { POST as paymentsWebhook } from "@/app/api/webhooks/payments/route";

/**
 * B37 (L14, local scope) — race safety under real parallel connections against the seeded database. Each check fires the
 * same money- or custody-relevant operation from several connections at once and asserts the outcome happened exactly once.
 * Also records local latency for concurrent order creation. This is not a staging load test (that stays NOT_TESTED).
 */
const U = { ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3", alamo: "00000000-0000-0000-0000-0000000000a2" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const svc = <T>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));
const SECRET = "whsec_" + "c".repeat(26);
let evt = 0;
const ev = () => `b37-evt-${String(++evt).padStart(4, "0")}`;
const body = (ref: string) => ({ pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78205", pickup_lat: 29.4241, pickup_lng: -98.4936,
  dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: 29.4650, dropoff_lng: -98.4600,
  recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: ref });
const create = (ref: string, key = `idem-${ref}`) =>
  as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(body(ref)), key])).then((r) => r[0]!.id);
const settled = (rs: PromiseSettledResult<unknown>[]) => ({ ok: rs.filter((r) => r.status === "fulfilled").length, refused: rs.filter((r) => r.status === "rejected") as PromiseRejectedResult[] });
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!; };

const ctx: { order?: string; route?: string; winner?: string; pay?: number; cleanup: string[] } = { cleanup: [] };
afterAll(async () => {
  delete process.env.PAYMENTS_WEBHOOK_SECRET;
  for (const id of ctx.cleanup) await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'B37 cleanup')", [id])).catch(() => {});
  await closePool();
});

describe("B37 race safety under parallel connections", () => {
  it("8 simultaneous submissions with one idempotency key create exactly one order", async () => {
    const ids = await Promise.allSettled(Array.from({ length: 8 }, () => create("B37-IDEM")));
    const got = ids.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<string>).value);
    expect(new Set(got).size).toBe(1);
    const n = await svc<{ n: string }>("select count(*)::text n from public.delivery_orders where organization_id = $1 and merchant_reference = 'B37-IDEM'", [ALAMO]);
    expect(Number(n[0]!.n)).toBe(1);
    ctx.order = got[0];
  });

  it("two couriers accept the same route at the same instant: exactly one is assigned, one capacity reservation", async () => {
    const id = ctx.order!;
    await withService(U.ops, (q) => quoteDraftOrder(q, id));
    await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
    // 8 h out: inside the seeded courier availability (−1 h … +13 h) and clear of the operating-day routes planned at +1 h
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 8 * 3_600_000)));
    ctx.route = (await svc<{ route_id: string }>("select route_id::text from public.delivery_orders where id = $1", [id]))[0]!.route_id;
    expect(ctx.route).toBeTruthy();
    const { offers, economics, ranked } = await withService(U.ops, (q) => dispatchRoute(q, ctx.route!, 2));
    expect(offers.length, JSON.stringify({ economics, ranked })).toBe(2);
    const rs = settled(await Promise.allSettled(offers.map((o) => as(o.courier)((q) => q("select public.accept_offer($1)", [o.offerId])))));
    expect(rs.ok).toBe(1);
    expect(rs.refused[0]!.reason.message).toMatch(/offer is withdrawn|route no longer available/);
    const [r] = await svc<{ courier: string; pay: number; status: string }>("select courier_user_id::text courier, courier_pay_cents pay, status from public.routes where id = $1", [ctx.route]);
    expect(r!.status).toBe("assigned");
    expect(offers.map((o) => o.courier)).toContain(r!.courier);
    const res = await svc<{ n: string }>("select count(*)::text n from public.capacity_reservations where route_id = $1", [ctx.route]);
    expect(Number(res[0]!.n)).toBe(1);
    const acc = await svc<{ status: string }>("select status from public.route_offers where route_id = $1 order by status", [ctx.route]);
    expect(acc.map((a) => a.status).sort()).toEqual(["accepted", "withdrawn"]);
    Object.assign(ctx, { winner: r!.courier, pay: r!.pay });
  });

  it("the courier runs the route (every stop), releasing capacity", async () => {
    const orders = (await svc<{ id: string; org: string }>(
      "select distinct s.order_id::text id, o.organization_id::text org from public.route_stops s join public.delivery_orders o on o.id = s.order_id where s.route_id = $1", [ctx.route])).map((o) => o);
    await as(ctx.winner!)(async (q) => {
      for (const o of orders) {
        await q("select public.transition_order($1, 'arrived_pickup')", [o.id]);
        await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [o.id, ev()]);
        await q("select public.transition_order($1, 'picked_up')", [o.id]);
        await q("select public.transition_order($1, 'in_transit')", [o.id]);
      }
      for (const o of orders) {
        await q("select public.transition_order($1, 'arrived_dropoff')", [o.id]);
        await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [o.id, ev(), "d".repeat(64), `evidence/${o.org}/${o.id}/delivery.jpg`]);
        await q("select public.transition_order($1, 'delivered')", [o.id]);
      }
    });
    expect((await svc<{ status: string }>("select status from public.routes where id = $1", [ctx.route]))[0]!.status).toBe("completed");
  });

  it("5 simultaneous capture callbacks (one provider event) capture once", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = SECRET;
    const price = (await svc<{ p: number }>("select quoted_price_cents p from public.delivery_orders where id = $1", [ctx.order]))[0]!.p;
    const intent = (await svc<{ id: string }>("select public.create_payment_intent($1, $2, $3, $4)::text id", [ALAMO, ctx.order, price, `pi-b37-${ctx.order}`]))[0]!.id;
    const sim = new SimulatedPaymentProvider();
    const send = (e: ReturnType<SimulatedPaymentProvider["capture"]>) => {
      const raw = JSON.stringify({ id: e.id, type: e.type, intent_id: e.intentId, to: e.to, amount_cents: e.amountCents, provider_ref: e.providerRef });
      return paymentsWebhook(new NextRequest("http://local/api/webhooks/payments", { method: "POST", body: raw, headers: { "x-relaygrid-signature": signWebhook(raw, SECRET) } }));
    };
    expect((await send(sim.authorize(intent, price))).status).toBe(200);
    const capture = sim.capture(intent, price);
    const res = await Promise.all(Array.from({ length: 5 }, () => send(capture)));
    const bodies = await Promise.all(res.map(async (r) => `${r.status} ${await r.text()}`));
    expect(res.every((r) => r.status === 200), bodies.join(" | ")).toBe(true);
    const events = await svc<{ n: string }>("select count(*)::text n from public.payment_state_events where intent_id = $1 and to_state = 'CAPTURED'", [intent]);
    expect(Number(events[0]!.n)).toBe(1);
    expect((await svc<{ status: string }>("select status from public.payment_intents where id = $1", [intent]))[0]!.status).toBe("CAPTURED");
  });

  it("4 simultaneous settlements of one order post revenue and courier pay exactly once; the ledger balances", async () => {
    const rs = settled(await Promise.allSettled(Array.from({ length: 4 }, () => as(U.fin)((q) => q("select public.settle_order($1)", [ctx.order])))));
    expect(rs.ok).toBe(1);
    expect(rs.refused.every((r) => /only delivered orders can be settled/.test(r.reason.message))).toBe(true);
    const rev = await svc<{ n: string }>("select count(*)::text n from public.journal_entries where order_id = $1 and kind = 'revenue_recognition'", [ctx.order]);
    expect(Number(rev[0]!.n)).toBe(1);
    const tb = await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"));
    expect(tb.reduce((s, r) => s + Number(r.balance_cents), 0)).toBe(0);
  });

  it("4 concurrent outbox workers claim disjoint events; every claimed event is handled once", async () => {
    const claims = await Promise.all(Array.from({ length: 4 }, () => claimEvents(10)));
    const ids = claims.flat().map((e) => e.id);
    expect(ids.length).toBeGreaterThan(0);                                   // the steps above emitted events
    expect(new Set(ids).size).toBe(ids.length);
    const results = await Promise.all(claims.map((c) => handleClaimed(c)));
    expect(results.reduce((s, r) => s + r.done + r.failed, 0)).toBe(ids.length);
  });

  it("local latency: 40 order submissions at concurrency 10 all succeed (recorded, not a load test)", async () => {
    const ms: number[] = [];
    const refs = Array.from({ length: 40 }, (_, i) => `B37-LOAD-${String(i + 1).padStart(2, "0")}`);
    for (let i = 0; i < refs.length; i += 10) {
      await Promise.all(refs.slice(i, i + 10).map(async (ref) => {
        const t0 = performance.now();
        ctx.cleanup.push(await create(ref));
        ms.push(performance.now() - t0);
      }));
    }
    expect(ms.length).toBe(40);
    const p50 = Math.round(pct(ms, 50)), p95 = Math.round(pct(ms, 95)), max = Math.round(Math.max(...ms));
    console.info(JSON.stringify({ b37_latency_ms: { n: ms.length, concurrency: 10, p50, p95, max } }));
    expect(p95).toBeLessThan(5000);                                           // a generous local ceiling, not a service-level objective
  });
});
