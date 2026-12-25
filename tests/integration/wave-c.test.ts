import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { OsrmRouting, FallbackRouting, ApproximateRouting, SA_TEST_POINTS as P } from "@/server/adapters/routing";
import { LocalFsStore } from "@/server/adapters/storage";
import { reconcileEvidence, storeEvidence } from "@/server/services/evidence";
import { SimulatedPaymentProvider, SimulatedScreeningProvider, signWebhook } from "@/server/adapters/payments";
import { POST as paymentsWebhook } from "@/app/api/webhooks/payments/route";
import { captureFromTemplate, deliverPending, TemplateError } from "@/server/services/notifications";
import { runAgentForEvent, runGovernedAgent } from "@/server/services/agents";
import { AGENT_EVENTS, EVENT_MATRIX, outcomeRate } from "@/domains/agents/events";
import { inferenceFromEnv } from "@/server/adapters/inference";
import type { AgentBrain } from "@/domains/agents/runtime";

// Wave C golden scenarios: G24 (SA routing quality), G29 (evidence), G36-G38 (payments/payouts/screening), G39
// (notifications), G40-G42 (governed agent event matrix). Synthetic data and simulated providers only.
const U = { ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3", hq: "00000000-0000-0000-0000-0000000000f1",
  alamo: "00000000-0000-0000-0000-0000000000a2", pearl: "00000000-0000-0000-0000-0000000000b1", courier: "00000000-0000-0000-0000-0000000000e1" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const one = async <T>(p: Promise<T[]>) => (await p)[0]!;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let evt = 0;
const ev = () => `wc-evt-${String(++evt).padStart(4, "0")}`;

async function readyOrder(ref: string, pickup = P.downtown!, dropoff = P.medical_center!) {
  const payload = { pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78205", pickup_lat: pickup.lat, pickup_lng: pickup.lng,
    dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: dropoff.lat, dropoff_lng: dropoff.lng,
    recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 2000, merchant_reference: ref };
  const { id } = await one(as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload), `idem-${ref}`])));
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  return id;
}
const routeRow = (id: string) => one(withService(U.ops, (q) => q<{ route_quality: string; total_miles: string; quality_detail: Record<string, unknown> }>(
  "select route_quality, total_miles, quality_detail from public.routes where id = $1", [id])));
const cancel = (id: string) => as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'scenario cleanup')", [id]));
const webhook = (body: object, secret = "whsec_" + "w".repeat(26), header?: string) => {
  const raw = JSON.stringify(body);
  return paymentsWebhook(new NextRequest("http://local/api/webhooks/payments", { method: "POST", body: raw,
    headers: { "x-relaygrid-signature": header ?? signWebhook(raw, secret) } }));
};

afterAll(closePool);

describe("G24 San Antonio routing quality (B23)", () => {
  it("a road-network estimate is disclosed and can only raise the pay basis; provider outage falls back with a reason", async () => {
    // OSRM contract fixture: 9.4 road miles for Downtown -> Medical Center (synthetic; not a verified measurement).
    const osrm = new OsrmRouting("http://osrm.test", { fetchImpl: (async () => new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 15128, duration: 1260 }], waypoints: [{ distance: 12 }, { distance: 18 }] }))) as typeof fetch });
    const o1 = await readyOrder("G24-ROAD");
    const r1 = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3), { routing: osrm }));
    expect(r1.created).toHaveLength(1);
    expect(r1.created[0]!.quality).toBe("ROAD_NETWORK_LOCAL");
    const row = await routeRow(r1.created[0]!.routeId);
    expect(row.route_quality).toBe("ROAD_NETWORK_LOCAL");
    expect(Number(row.total_miles)).toBeGreaterThanOrEqual(9.4);
    expect(row.quality_detail).toMatchObject({ source: "osrm:http://osrm.test", duration_quality: "APPROXIMATE", basis_rule: expect.stringContaining("never reduced") });
    await cancel(o1);

    const down = new OsrmRouting("http://osrm.test", { fetchImpl: (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch });
    const o2 = await readyOrder("G24-FALLBACK", P.airport!, P.stone_oak!);
    const r2 = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3), { routing: new FallbackRouting(down, new ApproximateRouting(13000)) }));
    const row2 = await routeRow(r2.created[0]!.routeId);
    expect(row2.route_quality).toBe("APPROXIMATE");
    expect(String(row2.quality_detail.fallback_reason)).toMatch(/osrm.*used approximate/);
    await cancel(o2);
  });
});

describe("G29 + G36-G38: evidence, payments, payouts, screening", () => {
  const ctx: Record<string, string> = {};
  let dir = "";
  it("courier evidence is validated, stored privately, registered and readable only by the right people", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "rg-g29-"));
    const store = new LocalFsStore(dir);
    ctx.o = await readyOrder("G29-EVIDENCE");
    const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3)));
    ctx.route = plan.created[0]!.routeId;
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, ctx.route!, 3));
    const offer = offers.find((x) => x.courier === U.courier)!;
    ctx.pay = String(offer.payCents);
    await as(U.courier)(async (q) => {
      await q("select public.accept_offer($1)", [offer.offerId]);
      await q("select public.transition_order($1, 'arrived_pickup')", [ctx.o]);
      await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [ctx.o, ev()]);
      await q("select public.transition_order($1, 'picked_up')", [ctx.o]);
      await q("select public.transition_order($1, 'in_transit')", [ctx.o]);
      await q("select public.transition_order($1, 'arrived_dropoff')", [ctx.o]);
    });
    await expect(as(U.courier)((q) => storeEvidence(q, store, { orderId: ctx.o!, kind: "delivery_photo", bytes: Buffer.from("GIF89a fake"), contentType: "image/png" })))
      .rejects.toThrow(/does not match/);
    const s = await as(U.courier)((q) => storeEvidence(q, store, { orderId: ctx.o!, kind: "delivery_photo", bytes: PNG, contentType: "image/png" }));
    ctx.key = s.key;
    await as(U.courier)(async (q) => {
      await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [ctx.o, ev(), s.sha256, s.key]);
      await q("select public.transition_order($1, 'delivered')", [ctx.o]);
    });
    expect((await one(as(U.alamo)((q) => q<{ m: { sha256: string } }>("select public.authorize_evidence_access($1) m", [s.key])))).m.sha256).toBe(s.sha256);
    await expect(as(U.pearl)((q) => q("select public.authorize_evidence_access($1)", [s.key]))).rejects.toThrow(/evidence not found/);
  });
  it("reconciliation finds missing bytes and orphan files without deleting anything", async () => {
    const store = new LocalFsStore(dir);
    const orphan = `evidence/${ALAMO}/${ctx.o}/stray-0000000000000000.png`;
    await mkdir(path.dirname(path.join(dir, orphan)), { recursive: true });
    await writeFile(path.join(dir, orphan), PNG);
    await rm(path.join(dir, ctx.key!));
    const rep = await withService(null, (q) => reconcileEvidence(q, store));
    expect(rep.missingBytes).toContain(ctx.key);
    expect(rep.orphanFiles).toContain(orphan);
    const log = await withService(null, (q) => q<{ action: string }>(
      "select l.action from public.evidence_access_log l join public.evidence_objects o on o.id = l.object_id where o.storage_path = $1 order by l.id", [ctx.key]));
    expect(log.map((l) => l.action)).toEqual(["upload", "view", "reconcile_missing"]);
    await rm(dir, { recursive: true, force: true });
  });
  it("G36 payment lifecycle through signed webhooks (simulated provider); tampering and replays are harmless", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = "whsec_" + "w".repeat(26);
    const price = (await one(withService(null, (q) => q<{ p: number }>("select quoted_price_cents p from public.delivery_orders where id = $1", [ctx.o])))).p;
    ctx.intent = (await one(withService(null, (q) => q<{ id: string }>("select public.create_payment_intent($1, $2, $3, $4)::text id", [ALAMO, ctx.o, price, `pi-${ctx.o}`])))).id;
    const sim = new SimulatedPaymentProvider();
    const send = async (e: ReturnType<SimulatedPaymentProvider["capture"]>) =>
      webhook({ id: e.id, type: e.type, intent_id: e.intentId, to: e.to, amount_cents: e.amountCents, provider_ref: e.providerRef });
    expect((await (await send(sim.authorize(ctx.intent!, price))).json()).state).toBe("AUTHORIZED");
    expect((await (await send(sim.capture(ctx.intent!, price))).json()).state).toBe("CAPTURED");
    expect((await (await send(sim.capture(ctx.intent!, price))).json()).state).toBe("CAPTURED");          // replay
    const forged = sim.refund(ctx.intent!, price, 1, true);
    expect((await webhook({ ...forged, intent_id: ctx.intent }, "not-the-secret-not-the-secret")).status).toBe(400);
    expect((await (await send(sim.refund(ctx.intent!, 300, 1, false))).json()).state).toBe("PARTIALLY_REFUNDED");
    const over = await send(sim.refund(ctx.intent!, price, 2, false));                                    // over-refund refused:
    expect([over.status, (await over.json()).status]).toEqual([202, "rejected"]);                         // B66: recorded for reconciliation
    expect((await one(withService(null, (q) => q<{ r: number }>("select refunded_cents r from public.payment_intents where id = $1", [ctx.intent])))).r).toBe(300);
    delete process.env.PAYMENTS_WEBHOOK_SECRET;
    expect((await webhook({ id: "evt_x", type: "x", intent_id: ctx.intent, to: "RECONCILED" })).status).toBe(503);
  });
  it("G37/G38 payout held without screening; consented simulated screening releases it; PAID posts once; ledger balances", async () => {
    await as(U.fin)((q) => q("select public.settle_order($1)", [ctx.o]));
    const pay = Number(ctx.pay);
    ctx.payout = (await one(as(U.fin)((q) => q<{ id: string }>("select public.create_payout_instruction($1, $2, null, $3)::text id", [U.courier, pay, `po-${ctx.o}`])))).id;
    const st = () => one(withService(null, (q) => q<{ status: string; hold_reason: string | null }>("select status, hold_reason from public.payout_instructions where id = $1", [ctx.payout])));
    expect(await st()).toMatchObject({ status: "HELD", hold_reason: expect.stringMatching(/screening/) });
    await expect(as(U.courier)((q) => q("select public.request_screening(false, 'consent-v1')"))).rejects.toThrow(/explicit consent/);
    const check = (await one(as(U.courier)((q) => q<{ id: string }>("select public.request_screening(true, 'consent-v1')::text id")))).id;
    const r = new SimulatedScreeningProvider().result(check);
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
    await as(U.fin)(async (q) => { await q("select public.release_payout_hold($1)", [ctx.payout]); await q("select public.approve_payout($1)", [ctx.payout]); });
    process.env.PAYMENTS_WEBHOOK_SECRET = "whsec_" + "w".repeat(26);
    const sim = new SimulatedPaymentProvider();
    for (const e of [sim.submitPayout(ctx.payout!), sim.settlePayout(ctx.payout!), sim.settlePayout(ctx.payout!)]) {
      expect((await webhook({ id: e.id, type: e.type, payout_id: e.payoutId, to: e.to, provider_ref: e.providerRef })).status).toBe(200);
    }
    delete process.env.PAYMENTS_WEBHOOK_SECRET;
    expect((await st()).status).toBe("PAID");
    const entries = await withService(null, (q) => q("select 1 from public.journal_entries where idempotency_key = $1", [`payout_instruction:${ctx.payout}`]));
    expect(entries).toHaveLength(1);
    const tb = await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"));
    expect(tb.reduce((s, x) => s + Number(x.balance_cents), 0)).toBe(0);
    const mine = await as(U.courier)((q) => q<{ status: string }>("select status from public.screening_checks"));
    expect(mine.map((m) => m.status)).toEqual(["SIMULATED_CLEAR"]);
  });
});

describe("G39 notifications: templates, consent, capture-only delivery (B31)", () => {
  it("renders versioned templates, honours consent, delivers in-app only", async () => {
    const base = { templateCode: "order.exception", recipientUserId: U.alamo, organizationId: ALAMO, vars: { order_ref: "G39-1", reason: "address check" } };
    const sms1 = await withService(null, (q) => captureFromTemplate(q, { ...base, channel: "sms", dedupeKey: "g39-sms-1" }));
    const inApp = await withService(null, (q) => captureFromTemplate(q, { ...base, channel: "in_app", dedupeKey: "g39-inapp-1" }));
    await as(U.alamo)((q) => q("select public.set_notification_preferences($1, null)", [JSON.stringify({ sms: true })]));
    const sms2 = await withService(null, (q) => captureFromTemplate(q, { ...base, channel: "sms", dedupeKey: "g39-sms-2" }));
    await expect(withService(null, (q) => captureFromTemplate(q, { ...base, vars: { order_ref: "x" }, channel: "in_app", dedupeKey: "g39-bad" }))).rejects.toThrow(TemplateError);
    for (let r = await withService(null, (q) => deliverPending(q, 500)); r.delivered + r.blocked > 0; r = await withService(null, (q) => deliverPending(q, 500))) { /* drain */ }
    const rows = await withService(null, (q) => q<{ id: string; status: string; body: string; template_version: number; outcome: string | null }>(
      `select n.id::text, n.status, n.body, n.template_version, (select outcome from public.notification_deliveries d where d.notification_id = n.id order by attempt desc limit 1) outcome
         from public.notifications n where n.id = any($1::uuid[])`, [[sms1, inApp, sms2]]));
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[sms1]).toMatchObject({ status: "suppressed", outcome: null });
    expect(by[inApp]).toMatchObject({ status: "captured", outcome: "delivered_in_app", template_version: 1, body: expect.stringContaining("G39-1") });
    expect(by[sms2]).toMatchObject({ status: "captured", outcome: "blocked_external_disabled" });
  });
});

describe("G40-G42 governed agents: event matrix, denials, failure recovery, outcome measures (B30)", () => {
  const INPUT: Record<string, unknown> = {
    ORDER_CREATED: { readyOrders: 3 }, CAPACITY_SHORTAGE: { history: [] }, DISPATCH_TIMEOUT: { ranked: [{ userId: U.courier, eligible: true, score: 0.8 }] },
    POLICY_EXCEPTION: { proposedAction: "pricing_policy.change" }, CUSTOMER_ISSUE: { kind: "late_delivery", orderRef: "g40" },
    RECONCILIATION_DIFFERENCE: { trialBalanceCents: 120, unbalancedEntries: 1 }, DAILY_OPERATIONS_CLOSED: { delivered: 4 },
    MERCHANT_INTEREST_RECEIVED: { prospects: [{ id: "p-1", stage: "lead", daysSinceTouch: 6 }] },
  };
  it("G40 every routed event reaches its agent; runs record event, instructions and why no model was used", async () => {
    for (const e of AGENT_EVENTS) {
      const r = await withService(null, (q) => runAgentForEvent(q, e, null, INPUT[e]));
      expect(r.agent).toBe(EVENT_MATRIX[e].agent);
      expect(["proposed", "escalated"]).toContain(r.status);
      expect(r.meta).toMatchObject({ mode: "deterministic_fallback", instructionVersion: "v1" });
      const row = await one(withService(null, (q) => q<{ event_type: string; mode: string; fallback_reason: string }>("select event_type, mode, fallback_reason from public.agent_runs where id = $1", [r.runId])));
      expect(row).toMatchObject({ event_type: e, mode: "deterministic_fallback", fallback_reason: expect.stringContaining("not configured") });
    }
    const guard = await withService(null, (q) => runAgentForEvent(q, "POLICY_EXCEPTION", null, INPUT.POLICY_EXCEPTION));
    expect(guard.proposal?.action).toBe("risk.flag");
  });
  it("G41 denied actions: forbidden or ungranted proposals are stored as denied; a killed agent runs nothing", async () => {
    for (const e of AGENT_EVENTS) {
      const forbidden: AgentBrain = () => ({ action: "ledger.transfer", capability: "read.metrics", payload: {}, confidence: 1, evidence: ["attempt"], estimatedCostCents: 0 });
      const r = await withService(null, (q) => runGovernedAgent(q, EVENT_MATRIX[e].agent, { organizationId: null, trigger: e, input: {} }, { brain: forbidden, eventType: e }));
      expect(r.status).toBe("denied");
    }
    const ungranted: AgentBrain = () => ({ action: "route_plan.propose", capability: "propose.route_plan", payload: {}, confidence: 1, evidence: ["x"], estimatedCostCents: 0 });
    expect((await withService(null, (q) => runGovernedAgent(q, "CLARA", { organizationId: null, trigger: "CUSTOMER_ISSUE", input: {} }, { brain: ungranted }))).denialReason)
      .toMatch(/not granted/);
    await as(U.hq)((q) => q("select public.set_agent_enabled('NEXUS', false, 'G41 kill-switch drill')"));
    expect((await withService(null, (q) => runAgentForEvent(q, "MERCHANT_INTEREST_RECEIVED", null, INPUT.MERCHANT_INTEREST_RECEIVED))).status).toBe("killed");
    await as(U.hq)((q) => q("select public.set_agent_enabled('NEXUS', true)"));
    const injected = inferenceFromEnv({ INFERENCE_PROVIDER: "anthropic", INFERENCE_MODEL: "test-model", INFERENCE_INPUT_USD_PER_MTOK: "4", INFERENCE_OUTPUT_USD_PER_MTOK: "20" },
      { messages: { create: async () => { throw new Error("must not be called: DB budget gate is closed"); } } } as never);
    const gated = await withService(null, (q) => runAgentForEvent(q, "CUSTOMER_ISSUE", null, INPUT.CUSTOMER_ISSUE, injected));
    expect(gated.meta.fallbackReason).toMatch(/disabled or monthly budget/);   // configured provider, but inference_mode=disabled in the DB
  });
  it("G42 failure recovery and outcome measures", async () => {
    for (const e of AGENT_EVENTS) {
      let calls = 0;
      const flaky: AgentBrain = () => { if (++calls === 1) throw new Error("transient upstream error");
        return { action: "note.propose", capability: "read.metrics", payload: {}, confidence: 0.99, evidence: ["retry succeeded"], estimatedCostCents: 0 }; };
      const def = EVENT_MATRIX[e].agent;
      const caps = (await one(withService(null, (q) => q<{ capabilities: string[] }>("select capabilities from public.agent_definitions where code = $1", [def])))).capabilities;
      const brain: AgentBrain = async (d, c) => ({ ...(await flaky(d, c)), capability: caps[0] as never });
      const r = await withService(null, (q) => runGovernedAgent(q, def, { organizationId: null, trigger: e, input: {} }, { brain, eventType: e }));
      expect(r).toMatchObject({ status: "proposed", attempts: 2 });
      const broken: AgentBrain = () => { throw new Error("always down"); };
      expect((await withService(null, (q) => runGovernedAgent(q, def, { organizationId: null, trigger: e, input: {} }, { brain: broken, eventType: e }))).status).toBe("failed");
    }
    const run = await withService(null, (q) => runAgentForEvent(q, "CUSTOMER_ISSUE", null, INPUT.CUSTOMER_ISSUE));
    await as(U.ops)((q) => q("select public.review_agent_run($1, 'accepted', 'draft fine as written')", [run.runId]));
    const reviews = await as(U.ops)((q) => q<{ decision: "accepted" | "rejected" }>(
      "select v.decision from public.agent_run_reviews v join public.agent_runs r on r.id = v.run_id where r.event_type = 'CUSTOMER_ISSUE'"));
    expect(outcomeRate(reviews)).toBe(1);
  });
});
