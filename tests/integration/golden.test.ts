import { afterAll, describe, expect, it } from "vitest";
import { closePool, withAnon, withService, withUser } from "@/server/db";
import { dispatchRoute, loadPolicies, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { processBatch } from "@/server/worker";
import { PILOT_COMPENSATION, PILOT_PRICING } from "@/domains/pricing/policy";

// Synthetic local demo identities (supabase/seed/local_demo.sql)
const U = {
  hq: "00000000-0000-0000-0000-0000000000f1", ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3",
  merchant: "00000000-0000-0000-0000-0000000000a2", merchantOwner: "00000000-0000-0000-0000-0000000000a1", otherMerchant: "00000000-0000-0000-0000-0000000000b1",
  customer: "00000000-0000-0000-0000-0000000000c1", courier: "00000000-0000-0000-0000-0000000000e1", fleetCourier: "00000000-0000-0000-0000-0000000000e2",
};
const ALAMO = "10000000-0000-0000-0000-00000000000a";
const TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: Parameters<typeof withUser<T>>[1]) => withUser({ sub, aal: "aal2" }, fn);
const payload = (ref: string) => ({ pickup_address: "1100 S Alamo St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936,
  dropoff_address: "6000 Broadway, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651,
  recipient_name: "Rosa M", recipient_phone: "+1 210 555 0142", package_count: 1, weight_grams: 2500, merchant_reference: ref, service_category: "flowers" });

afterAll(closePool);

describe("policy mirror", () => {
  it("TS pilot constants equal the ACTIVE database policies (no drift)", async () => {
    const p = await withService(null, (q) => loadPolicies(q));
    expect(p.pricing).toEqual(PILOT_PRICING);
    expect(p.compensation).toEqual(PILOT_COMPENSATION);
  });
});

describe("G01 merchant order → quote → plan → offer → accept → custody → deliver → settle", () => {
  const ctx: Record<string, string> = {};
  it("merchant creates an order (RLS: authenticated role)", async () => {
    const [r] = await as(U.merchant)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload("G01-INT")), "idem-g01-int-0001"]));
    ctx.order = r!.id;
    expect(ctx.order).toMatch(/[0-9a-f-]{36}/);
  });
  it("service quotes with the engine; DB records the immutable quote", async () => {
    const quote = await withService(U.ops, (q) => quoteDraftOrder(q, ctx.order!));
    expect(quote.economically_viable).toBe(true);
    const [o] = await as(U.merchant)((q) => q<{ status: string; quoted_price_cents: number }>("select status, quoted_price_cents from public.delivery_orders where id = $1", [ctx.order]));
    expect(o).toEqual({ status: "quoted", quoted_price_cents: quote.price_cents });
  });
  it("other merchant cannot see the order", async () => {
    const rows = await as(U.otherMerchant)((q) => q("select 1 from public.delivery_orders where id = $1", [ctx.order]));
    expect(rows).toHaveLength(0);
  });
  it("merchant confirms and readies", async () => {
    await as(U.merchant)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [ctx.order]); await q("select public.transition_order($1, 'ready_for_pickup')", [ctx.order]); });
  });
  it("ATLAS-equivalent planner builds a feasible route through create_route_plan", async () => {
    const res = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 60 * 60000)));
    expect(res.unroutable).toEqual([]);
    expect(res.created).toHaveLength(1);
    ctx.route = res.created[0]!.routeId;
    expect(res.created[0]!.targetPayCents).toBeGreaterThanOrEqual(PILOT_COMPENSATION.params.min_guaranteed_cents);
  });
  it("RELAY ranks couriers and offers through the guarded RPC (floors enforced in DB)", async () => {
    const res = await withService(U.ops, (q) => dispatchRoute(q, ctx.route!, 2));
    expect(res.offers.length).toBeGreaterThanOrEqual(1);
    for (const o of res.offers) expect(o.payCents).toBeGreaterThanOrEqual(PILOT_COMPENSATION.params.min_guaranteed_cents);
    ctx.offer = res.offers.find((o) => o.courier === U.courier)?.offerId ?? res.offers[0]!.offerId;
    ctx.courier = res.offers.find((o) => o.offerId === ctx.offer)!.courier;
  });
  it("G06: a $2 offer for this route is rejected by the database", async () => {
    await expect(withService(U.ops, (q) => q("select public.create_route_offer($1, $2, 200)", [ctx.route, U.fleetCourier]))).rejects.toThrow(/guaranteed pay 200 below minimum/);
  });
  it("courier sees the disclosure before accepting, then accepts", async () => {
    const [offer] = await as(ctx.courier!)((q) => q<{ disclosure: Record<string, unknown> }>("select disclosure from public.route_offers where id = $1", [ctx.offer]));
    expect(offer!.disclosure).toHaveProperty("guaranteed_pay_cents");
    await as(ctx.courier!)((q) => q("select public.accept_offer($1)", [ctx.offer]));
  });
  it("custody chain + delivery evidence gate", async () => {
    const c = as(ctx.courier!);
    await c(async (q) => {
      await q("select public.transition_order($1, 'arrived_pickup')", [ctx.order]);
      await q("select public.record_custody_event($1, 'pickup_scan', 'int-evt-1', null, null, '{}', 29.4106, -98.4936, now())", [ctx.order]);
      await q("select public.transition_order($1, 'picked_up')", [ctx.order]);
      await q("select public.transition_order($1, 'in_transit')", [ctx.order]);
      await q("select public.transition_order($1, 'arrived_dropoff')", [ctx.order]);
    });
    await expect(c((q) => q("select public.transition_order($1, 'delivered')", [ctx.order]))).rejects.toThrow(/missing delivery photo/);
    await c(async (q) => {
      await q("select public.record_custody_event($1, 'delivery_photo', 'int-evt-2', $2, $3, '{}', 29.476, -98.4651, now())",
        [ctx.order, "b".repeat(64), `evidence/${ALAMO}/${ctx.order}/delivery.jpg`]);
      await q("select public.transition_order($1, 'delivered')", [ctx.order]);
    });
  });
  it("finance settles; ledger balances (simulated payments)", async () => {
    await as(U.fin)((q) => q("select public.settle_order($1)", [ctx.order]));
    const tb = await as(U.fin)((q) => q<{ account_code: string; balance_cents: string }>("select * from public.trial_balance()"));
    expect(tb.reduce((s, r) => s + Number(r.balance_cents), 0)).toBe(0);
  });
  it("outbox worker captures notifications (capture-only) and the merchant sees them", async () => {
    let failed = 0; // drain: other suites may have queued events first (file order is not guaranteed)
    for (let r = await processBatch(100); r.done + r.failed > 0; r = await processBatch(100)) failed += r.failed;
    expect(failed).toBe(0);
    const n = await as(U.merchant)((q) => q<{ template: string; status: string }>("select template, status from public.notifications where order_id = $1", [ctx.order]));
    expect(n.map((x) => x.template)).toContain("order.delivered");
    expect(n.every((x) => x.status === "captured")).toBe(true);
  });
  it("founder command center reflects the delivery from live records", async () => {
    const [{ cc }] = (await as(U.hq)((q) => q<{ cc: Record<string, Record<string, number>> }>("select public.command_center() cc"))) as [{ cc: Record<string, Record<string, number>> }];
    expect(cc.orders!.delivered_today).toBeGreaterThanOrEqual(1);
    expect(cc.finance_today_cents!.revenue).toBeGreaterThan(0);
  });
  it("tracking link works for anon without PII", async () => {
    const [{ token }] = (await as(U.merchant)((q) => q<{ token: string }>("select public.create_tracking_link($1) token", [ctx.order]))) as [{ token: string }];
    const [{ t }] = (await withAnon((q) => q<{ t: Record<string, unknown> }>("select public.get_tracking($1) t", [token]))) as [{ t: Record<string, unknown> }];
    expect(t.status).toBe("settlement_pending");
    expect(JSON.stringify(t)).not.toMatch(/Rosa|Broadway|210 555/); // phone pattern, not bare digits (timestamps can contain 555)
  });
});

describe("governed agents through the outbox", () => {
  it("exception → CLARA drafts (simulated, recorded); landing interest → NEXUS follow-up proposal", async () => {
    await withAnon((q) => q("select public.submit_merchant_interest($1)", [JSON.stringify({ business_name: "King William Cafe", contact_email: "hello@kwcafe.test", consent_to_contact: true })]));
    const [{ id }] = (await as(U.merchant)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload("G-EXC")), "idem-gexc-0001"]))) as [{ id: string }];
    await as(U.ops)((q) => q("select public.open_exception('incorrect_address', $1, 'suite missing', 'sev3')", [id]));
    await processBatch(100);
    const runs = await as(U.ops)((q) => q<{ agent_code: string; status: string; mode: string; fallback_reason: string | null; instruction_version: string | null }>(
      "select agent_code, status, mode, fallback_reason, instruction_version from public.agent_runs order by created_at"));
    // B30: no model is configured, so worker runs are deterministic fallbacks that say why and which instructions applied.
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_code: "CLARA", status: "proposed", mode: "deterministic_fallback", instruction_version: "v1",
        fallback_reason: expect.stringContaining("not configured") }),
      expect.objectContaining({ agent_code: "NEXUS", mode: "deterministic_fallback" })]));
  });
  it("killed agent records a killed run, never a proposal", async () => {
    await as(U.hq)((q) => q("select public.set_agent_enabled('CLARA', false, 'integration kill test')"));
    const [{ id }] = (await as(U.merchant)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload("G-KILL")), "idem-gkill-0001"]))) as [{ id: string }];
    await as(U.ops)((q) => q("select public.open_exception('incorrect_address', $1, 'suite missing', 'sev3')", [id]));
    await processBatch(100);
    const [last] = await as(U.ops)((q) => q<{ status: string }>("select status from public.agent_runs where agent_code = 'CLARA' order by created_at desc limit 1"));
    expect(last!.status).toBe("killed");
    await as(U.hq)((q) => q("select public.set_agent_enabled('CLARA', true)"));
  });
});

describe("G02 customer (B2C) order", () => {
  it("customer creates an order in the platform org and reads only their own", async () => {
    const [{ id }] = (await as(U.customer)((q) => q<{ id: string }>("select public.create_customer_order($1, 'cust-key-0001')::text id", [JSON.stringify(payload(""))]))) as [{ id: string }];
    const mine = await as(U.customer)((q) => q<{ id: string }>("select id::text from public.delivery_orders"));
    expect(mine.map((r) => r.id)).toEqual([id]);
  });
});
