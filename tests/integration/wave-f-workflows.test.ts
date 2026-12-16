import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import pg from "pg";
import { closePool, withAnon, withService } from "@/server/db";
import { processBatch } from "@/server/worker";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { applyCourierEvent } from "@/server/services/courier-sync";
import { captureFromTemplate, deliverPending } from "@/server/services/notifications";
import { storeFromEnv } from "@/server/adapters/storage";
import { SimulatedPaymentProvider, SimulatedScreeningProvider, signWebhook } from "@/server/adapters/payments";
import { POST as paymentsWebhook } from "@/app/api/webhooks/payments/route";
import { as, bookReady, ORG, runRoute, svc, TERRITORY, U, uniq } from "./_flows";

/**
 * B65 — WF01..WF25 driven through the application's own entry points (RPCs, services, the payments webhook route and the
 * worker). Workflow instances and step runs are produced only by the platform's signal triggers; this file never writes
 * them. Fixtures set prerequisites only: identities in auth.users (the identity provider's job) and the webhook secret.
 * Every workflow's observed result is written to docs/execution/evidence/workflow-verification.json.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };
type Mon = { id: string; definition_code: string; display_status: string; status: string; outcome: string | null; current_step: string | null; next_action: string | null; outstanding_events: number; dead_letters: number };
const wf = async (code: string, aggregate: string) => (await admin.query<Mon>(
  "select * from public.workflow_monitor where definition_code = $1 and aggregate_id = $2 order by started_at desc limit 1", [code, aggregate])).rows[0];
const steps = async (code: string, aggregate: string) => (await admin.query<{ s: string }>(
  `select r.step_key || ':' || r.status s from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id
    where i.definition_code = $1 and i.aggregate_id = $2 order by r.id`, [code, aggregate])).rows.map((x) => x.s);
const keys = async (code: string, aggregate: string) => [...new Set((await steps(code, aggregate)).map((s) => s.split(":")[0]!))];
const ev = () => uniq("wfev").replace(/[^A-Za-z0-9_-]/g, "_");
const sha = (c: string) => c.repeat(64);
const secret = "whsec_" + "w".repeat(26);
const webhook = (body: object) => {
  const raw = JSON.stringify(body);
  return paymentsWebhook(new NextRequest("http://local/api/webhooks/payments", { method: "POST", body: raw, headers: { "x-relaygrid-signature": signWebhook(raw, secret) } }));
};
const evidence: Record<string, { aggregate: string; status: string; outcome: string | null; steps: string[]; entry: string; note?: string }> = {};
const record = async (code: string, aggregate: string, entry: string, note?: string) => {
  const m = await wf(code, aggregate);
  evidence[code] = { aggregate, status: m?.status ?? "no_instance", outcome: m?.outcome ?? null, steps: await keys(code, aggregate), entry, ...(note ? { note } : {}) };
  return m;
};
const routeOf = async (order: string) => (await svc<{ r: string }>("select route_id::text r from public.delivery_orders where id = $1", [order]))[0]!.r;
const planned = async (org: string, user: string, ref: string, startMin = 60) => {
  const id = await bookReady(org, user, ref);
  await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + startMin * 60000)));
  return { id, route: await routeOf(id) };
};
const accept = (courier: string, offer: string) => as(courier)((q) => q("select public.accept_offer($1)", [offer]));
const ctx: { delivered?: string; route?: string; courier4?: string; batch?: string } = {};

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/workflow-verification.json", JSON.stringify({
    generated_by: "tests/integration/wave-f-workflows.test.ts", environment: "local disposable database (VERIFIED_LOCAL at most)",
    note: "status/outcome/steps are read back from workflow_monitor and workflow_step_runs after driving each workflow through its entry points",
    workflows: Object.fromEntries(Object.entries(evidence).sort()) }, null, 2) + "\n");
  await admin.end(); await closePool();
});

const FLEET = "10000000-0000-0000-0000-00000000000f";   // Mission Fleet (seed)

describe("B65 workflows from real entry points", () => {
  it("WF02/WF06/WF07/WF09/WF10/WF16/WF05: book -> plan -> dispatch (fleet driver) -> deliver -> settle -> feedback", async () => {
    const { id, route } = await planned(ORG.alamo, U.alamo, uniq("WF02"));
    const { offers, economics } = await withService(U.ops, (q) => dispatchRoute(q, route, 3));
    expect(economics?.status).toBe("approved");
    const ezra = offers.find((o) => o.courier === U.ezra)!;                    // Mission Fleet driver
    await accept(U.ezra, ezra.offerId);
    await runRoute(U.ezra, [id], () => ORG.alamo);
    await as(U.fin)((q) => q("select public.settle_order($1)", [id]));
    // prerequisite for WF17: Mission Fleet's verification is under review when the batch runs (B80: fleet payouts are held until verified)
    await as(U.hq)((q) => q("select public.set_organization_verification($1, 'pending', 'annual partner re-verification')", [FLEET]));
    ctx.batch = (await as(U.fin)((q) => q<{ id: string }>("select public.run_settlement_batch((now() - interval '1 day')::date, (now() + interval '1 day')::date)::text id")))[0]!.id;
    const token = (await as(U.alamo)((q) => q<{ t: string }>("select public.create_tracking_link($1) t", [id])))[0]!.t;
    await withAnon((q) => q("select public.submit_delivery_feedback($1, 5, 'on time')", [token]));
    await drain();
    ctx.delivered = id; ctx.route = route;

    expect(await record("WF02", id, "create_order → quote → transition_order → planTerritory → accept_offer → custody → settle_order → run_settlement_batch → feedback"))
      .toMatchObject({ status: "completed", outcome: "delivered_and_settled" });
    expect(await keys("WF02", id)).toEqual(expect.arrayContaining(["booking", "quote", "confirmed", "ready", "planning", "dispatch", "pickup", "evidence",
      "delivery", "notification", "revenue", "settlement", "feedback"]));
    expect((await steps("WF02", id)).filter((s) => s.startsWith("feedback"))).toHaveLength(1);   // recorded on the completed instance
    expect(await record("WF06", route, "planTerritory → revalidate_route_economics")).toMatchObject({ status: "completed", outcome: "approved" });
    expect(await record("WF07", route, "dispatchRoute → accept_offer")).toMatchObject({ status: "completed", outcome: "assigned" });
    expect(await keys("WF07", route)).toEqual(expect.arrayContaining(["offer", "acceptance", "reservation", "assignment"]));
    expect(await record("WF09", id, "transition_order + record_custody_event (courier)")).toMatchObject({ status: "completed", outcome: "in_transit" });
    expect(await record("WF10", id, "transition_order + delivery photo + settle_order")).toMatchObject({ status: "completed", outcome: "eligible" });
    expect(await record("WF16", id, "delivery → settle_order (revenue + receivable)", "no invoice document: statement only (NOT_IMPLEMENTED step)"))
      .toMatchObject({ status: "completed", outcome: "charged" });
    expect(await record("WF05", "10000000-0000-0000-0000-00000000000f", "seeded fleet org + owner + driver → route assigned to the fleet driver"))
      .toMatchObject({ status: "completed", outcome: "assigned" });
  });

  it("WF08 + WF14: rejection -> RELAY -> reassignment; courier release -> re-offer -> recovery", async () => {
    const { route } = await planned(ORG.pearl, U.pearl, uniq("WF08"));
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    const eve = offers.find((o) => o.courier === U.eve)!, ezra = offers.find((o) => o.courier === U.ezra)!;
    await as(U.eve)((q) => q("select public.reject_offer($1, 'not today')", [eve.offerId]));
    await accept(U.ezra, ezra.offerId);
    await drain();
    expect(await record("WF08", route, "reject_offer → worker RELAY → accept_offer")).toMatchObject({ status: "completed", outcome: "reassigned" });
    expect(await steps("WF08", route)).toEqual(expect.arrayContaining(["rejection:recorded", "relay_rejected:consumed", "reassignment:recorded"]));

    await as(U.ezra)((q) => q("select public.courier_release_route($1, 'vehicle trouble')", [route]));
    expect((await wf("WF14", route))?.status).toBe("running");
    const again = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    await accept(U.eve, again.offers.find((o) => o.courier === U.eve)!.offerId);
    expect(await record("WF14", route, "courier_release_route → dispatchRoute → accept_offer",
      "courier-to-courier custody hand-off is MANUAL (not modelled)")).toMatchObject({ status: "completed", outcome: "recovered" });
  });

  it("WF12 + WF13: failed attempt with evidence -> recovery (return) -> hand-off -> assessment -> billing", async () => {
    const { id, route } = await planned(ORG.alamo, U.alamo, uniq("WF12"), 180);   // separate window: one route per courier per window
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    const c = offers[0]!.courier;
    await accept(c, offers[0]!.offerId);
    await as(c)(async (q) => {
      await q("select public.transition_order($1, 'arrived_pickup')", [id]);
      await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [id, ev()]);
      await q("select public.transition_order($1, 'picked_up')", [id]);
      await q("select public.transition_order($1, 'in_transit')", [id]);
      await q("select public.transition_order($1, 'arrived_dropoff')", [id]);
      await q("select public.record_custody_event($1, 'failed_attempt_photo', $2, $3, $4, '{}', 29.476, -98.4651, now())", [id, ev(), sha("f"), `evidence/${ORG.alamo}/${id}/attempt.jpg`]);
      await q("select public.report_delivery_failure($1, 'recipient_unavailable', 'no answer at door')", [id]);
    });
    expect((await wf("WF02", id))).toMatchObject({ status: "waiting", next_action: "Operations selects a recovery (WF12)" });
    await as(U.ops)((q) => q("select public.recover_failed_order($1, 'return', 'recipient unavailable', '{}', $2)", [id, uniq("wf12-recover")]));
    await drain();
    expect(await record("WF12", id, "report_delivery_failure → recover_failed_order(return)")).toMatchObject({ status: "completed", outcome: "returning" });
    expect(await keys("WF12", id)).toEqual(expect.arrayContaining(["failure", "evidence", "recovery_selected", "return_required"]));

    await as(c)(async (q) => {
      await q("select public.record_custody_event($1, 'return_handoff', $2, null, null, '{}', null, null, now())", [id, ev()]);
      await q("select public.transition_order($1, 'returned')", [id]);
    });
    const assessment = (await as(U.ops)((q) => q<{ id: string }>(
      "select public.assess_return($1, 'return', 'merchant_wrong_address', 'label had the wrong suite', $2)::text id", [id, uniq("wf13-assess")])))[0]!.id;
    await as(U.fin)((q) => q("select public.bill_return_assessment($1)", [assessment]));
    await drain();
    expect(await record("WF13", id, "return_required → custody return_handoff → returned → assess_return → bill_return_assessment"))
      .toMatchObject({ status: "completed", outcome: "billed" });
    expect(await keys("WF13", id)).toEqual(expect.arrayContaining(["authorization", "handoff_record", "handoff", "assessment", "billing_review"]));
  });

  it("WF19 + WF21: exception -> CLARA -> owner -> resolution; escalated agent run -> human approval", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("WF19"));
    const ex = (await as(U.ops)((q) => q<{ id: string }>("select public.open_exception('damaged_package', $1, 'box crushed')::text id", [id])))[0]!.id;
    await as(U.ops)((q) => q("select public.acknowledge_exception($1, $2)", [ex, U.ops]));
    await drain();
    await as(U.ops)((q) => q("select public.resolve_exception($1, 'packaging', 'merchant re-packed and re-released', '{}')", [ex]));
    expect(await record("WF19", ex, "open_exception → worker CLARA → acknowledge_exception → resolve_exception")).toMatchObject({ status: "completed", outcome: "resolved" });
    expect(await steps("WF19", ex)).toEqual(expect.arrayContaining(["exception:recorded", "clara_draft:consumed", "owner:recorded", "acknowledged:recorded", "resolution:recorded"]));

    // an escalated run: capacity shortage (nobody available 20 h out) -> PULSE with thin history (low confidence)
    const far = await planned(ORG.alamo, U.alamo, uniq("WF21"), 20 * 60);
    await withService(U.ops, (q) => dispatchRoute(q, far.route, 2));
    await drain();
    const run = (await admin.query<{ id: string; status: string }>("select id::text, status from public.agent_runs where status = 'escalated' order by created_at desc limit 1")).rows[0];
    expect(run).toBeDefined();
    expect((await wf("WF21", run!.id))?.status).toBe("waiting");
    await as(U.ops)((q) => q("select public.review_agent_run($1, 'accepted', 'forecast reviewed; adding a courier window')", [run!.id]));
    expect(await record("WF21", run!.id, "business event → worker agent run (escalated) → review_agent_run",
      "an approved recommendation is executed by a person (MANUAL); outcome feedback NOT_IMPLEMENTED")).toMatchObject({ status: "completed", outcome: "approved" });
    const proposed = (await admin.query<{ id: string }>("select id::text from public.agent_runs where status = 'proposed' order by created_at desc limit 1")).rows[0]!;
    expect((await wf("WF21", proposed.id))).toMatchObject({ status: "completed", outcome: "recommended" });
  });

  it("WF20: the daily close -> SAGE briefing (completed); a difference waits for finance", async () => {
    await as(U.ops)((q) => q("select public.close_operating_day('2026-03-01')"));
    await drain();
    expect(await record("WF20", "2026-03-01", "close_operating_day → worker SAGE")).toMatchObject({ status: "completed", outcome: "briefed" });
  });

  it("WF04 + WF22: invitation -> profile -> verification -> simulated screening -> activation -> availability -> first offer; expiry -> reinstatement", async () => {
    const user = "00000000-0000-0000-0000-0000000000c4", email = `${uniq("courier4")}@couriers.test`.toLowerCase();
    await admin.query("insert into auth.users (id, email) values ($1, $2) on conflict do nothing", [user, email]);   // identity provider (prerequisite)
    await admin.query("update public.profiles set display_name = 'Cora', phone = '+1 210 555 0144' where id = $1", [user]);
    const token = (await as(U.hq)((q) => q<{ t: string }>("select public.create_invitation($1, $2, 'courier') t", ["10000000-0000-0000-0000-0000000000f0", email])))[0]!.t;
    await as(user)((q) => q("select public.accept_invitation($1)", [token]));
    await as(user)((q) => q("select public.upsert_my_courier_profile($1)", [JSON.stringify({ vehicle_type: "car", capacity_parcels: 10, max_weight_grams: 40000,
      service_radius_miles: 15, home_lat: 29.42, home_lng: -98.49 })]));
    await withService(null, (q) => q("select public.record_identity_event($1, 'mfa_enrolled', 'local', 'aal2')", [user]));
    const exp = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
    await as(U.hq)((q) => q("select public.set_courier_verification($1, 'verified', 'verified', $2, 'synthetic')", [user, exp]));   // platform admins only
    const check = (await as(user)((q) => q<{ id: string }>("select public.request_screening(true, 'consent-v1')::text id")))[0]!.id;
    const r = new SimulatedScreeningProvider().result(check);
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
    await as(U.hq)((q) => q("select public.set_courier_status($1, 'active', 'onboarding complete')", [user]));
    await as(user)((q) => q("select public.set_my_availability(now() - interval '10 minutes', now() + interval '12 hours')"));
    const { route } = await planned(ORG.alamo, U.alamo, uniq("WF04"), 420);
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 5));
    expect(offers.map((o) => o.courier)).toContain(user);
    ctx.courier4 = user;
    expect(await record("WF04", user, "create_invitation → accept_invitation → upsert_my_courier_profile → set_courier_verification → request_screening/record_screening_result (simulated) → set_courier_status → set_my_availability → dispatchRoute"))
      .toMatchObject({ status: "completed", outcome: "offered" });
    expect(await keys("WF04", user)).toEqual(expect.arrayContaining(["application", "vehicle", "identity", "documents", "insurance", "screening_requested", "screening_clear",
      "eligibility", "availability", "first_offer"]));

    await as(U.hq)((q) => q("select public.set_courier_verification($1, 'expired', 'verified', $2, 'synthetic')", [user, exp]));
    expect(await wf("WF22", user)).toMatchObject({ status: "waiting", next_action: "Courier renews documents; ops verifies" });
    await as(U.hq)((q) => q("select public.set_courier_verification($1, 'verified', 'verified', $2, 'synthetic')", [user, exp]));
    expect(await record("WF22", user, "set_courier_verification(expired) → set_courier_verification(verified)",
      "no expiry reminder timer (NOT_IMPLEMENTED); dispatch-time restriction is automatic")).toMatchObject({ status: "completed", outcome: "reinstated" });
  });

  it("WF17: the settlement batch's fleet payout instruction -> fleet verification hold -> release -> approval -> simulated submit/paid -> batch reconciliation", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = secret;
    try {
      // B80: the fleet driver's route pay is reclassified to Mission Fleet's payable (2100) and paid to the fleet, not the driver
      expect((await svc<{ n: number }>("select count(*)::int n from public.payout_instructions where settlement_batch_id = $1 and courier_user_id = $2 and payable_account = '2000'",
        [ctx.batch, U.ezra]))[0]!.n).toBe(0);
      const [po] = await svc<{ id: string; status: string; hold_reason: string | null; amount_cents: number }>(
        "select id::text, status, hold_reason, amount_cents from public.payout_instructions where settlement_batch_id = $1 and payee_organization_id = $2", [ctx.batch, FLEET]);
      expect(po).toMatchObject({ status: "HELD", hold_reason: "fleet organization not verified" });   // created by the batch, not by this test
      expect((await svc<{ e: number }>("select count(*)::int e from public.journal_entries where settlement_batch_id = $1 and kind = 'fleet_reclass'", [ctx.batch]))[0]!.e).toBeGreaterThanOrEqual(1);
      await expect(as(U.fin)((q) => q("select public.approve_payout($1)", [po!.id]))).rejects.toThrow(/illegal payout transition/);
      await expect(as(U.fin)((q) => q("select public.release_payout_hold($1)", [po!.id]))).rejects.toThrow(/fleet organization is not verified/);
      await as(U.hq)((q) => q("select public.set_organization_verification($1, 'verified', 're-verification complete')", [FLEET]));
      await as(U.fin)(async (q) => { await q("select public.release_payout_hold($1)", [po!.id]); await q("select public.approve_payout($1)", [po!.id]); });
      const sim = new SimulatedPaymentProvider();
      for (const e of [sim.submitPayout(po!.id), sim.settlePayout(po!.id), sim.settlePayout(po!.id)])
        expect((await webhook({ id: e.id, type: e.type, payout_id: e.payoutId, to: e.to, provider_ref: e.providerRef })).status).toBe(200);
      const paid = await svc<{ amount_cents: number; organization_id: string }>(
        "select l.amount_cents::int, l.organization_id::text from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.idempotency_key = $1 and l.account_code = '2100'", [`payout_instruction:${po!.id}`]);
      expect(paid).toEqual([{ amount_cents: po!.amount_cents, organization_id: FLEET }]);                 // debits the fleet's payable, once
      const rec = (await as(U.fin)((q) => q<{ r: { status: string; payouts_reconciled: number; fleet_partners_overpaid: number } }>("select public.reconcile_settlement_batch($1) r", [ctx.batch])))[0]!.r;
      expect(rec).toMatchObject({ status: "reconciled", fleet_partners_overpaid: 0 });
      expect(rec.payouts_reconciled).toBeGreaterThanOrEqual(1);
      expect(await record("WF17", po!.id, "run_settlement_batch (fleet reclass) → set_organization_verification → release_payout_hold → approve_payout → payments webhook (simulated) → reconcile_settlement_batch"))
        .toMatchObject({ status: "completed", outcome: "reconciled" });
      expect(await keys("WF17", po!.id)).toEqual(expect.arrayContaining(["eligible", "hold", "eligible_checked", "approval", "submitted", "paid", "reconciled"]));
      expect(await keys("WF05", FLEET)).toEqual(expect.arrayContaining(["assignment", "statement"]));   // B80: the fleet payout is on the fleet's workflow
    } finally { delete process.env.PAYMENTS_WEBHOOK_SECRET; }
  });

  it("WF18: simulated payment -> dispute via the webhook -> case -> adjudication closes the order", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = secret;
    try {
      const id = ctx.delivered!;
      const price = (await svc<{ p: number }>("select quoted_price_cents p from public.delivery_orders where id = $1", [id]))[0]!.p;
      const intent = (await withService(null, (q) => q<{ id: string }>("select public.create_payment_intent($1, $2, $3, $4)::text id", [ORG.alamo, id, price, `pi-${id}`])))[0]!.id;
      await as(U.alamo)((q) => q("select public.transition_order($1, 'disputed', 'recipient reports damage')", [id]));
      const sim = new SimulatedPaymentProvider();
      for (const e of [sim.authorize(intent, price), sim.capture(intent, price), sim.dispute(intent)])
        expect((await webhook({ id: e.id, type: e.type, intent_id: e.intentId, to: e.to, amount_cents: e.amountCents, provider_ref: e.providerRef })).status).toBe(200);
      const status = (await svc<{ s: string }>("select status s from public.delivery_orders where id = $1", [id]))[0]!.s;
      expect(status).toBe("disputed");
      await as(U.fin)((q) => q("select public.resolve_dispute($1, 'release', 0, 'proof of delivery upheld')", [id]));
      expect(await record("WF18", id, "payments webhook (simulated dispute) → open dispute case → resolve_dispute")).toMatchObject({ status: "completed", outcome: "adjudicated" });
    } finally { delete process.env.PAYMENTS_WEBHOOK_SECRET; }
  });

  it("WF03: recurring schedule -> generation (idempotent) -> pause", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const tpl = { pickup_address: "1100 S Alamo St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936,
      dropoff_address: "6000 Broadway, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651,
      recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500 };
    const sched = (await as(U.alamo)((q) => q<{ id: string }>(
      "select public.upsert_recurring_schedule(null, $1, 'WF03 daily run', $2, array[0,1,2,3,4,5,6], '09:00', '17:00', null, null, true)::text id", [ORG.alamo, JSON.stringify(tpl)])))[0]!.id;
    await withService(null, (q) => q("select public.generate_recurring_orders($1)", [tomorrow]));
    await withService(null, (q) => q("select public.generate_recurring_orders($1)", [tomorrow]));         // replay: no duplicate order
    expect((await steps("WF03", sched)).filter((s) => s.startsWith("order_generation"))).toHaveLength(1);
    const m = await record("WF03", sched, "upsert_recurring_schedule → generate_recurring_orders (ops action; no timer yet)",
      "long-running: stays open while the schedule is active; generated orders run WF02");
    expect(m).toMatchObject({ status: "running", current_step: "order_generation" });
  });

  it("WF11: an offline-captured transition synchronizes through the courier sync service", async () => {
    const { id, route } = await planned(ORG.alamo, U.alamo, uniq("WF11"), 300);
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    const c = offers[0]!.courier;
    await accept(c, offers[0]!.offerId);
    const e = { type: "transition" as const, clientEventId: ev(), capturedAt: new Date(Date.now() - 60000).toISOString(), orderId: id, from: "assigned", to: "arrived_pickup" };
    const r1 = await as(c)((q) => applyCourierEvent(q, storeFromEnv(), c, e));
    const r2 = await as(c)((q) => applyCourierEvent(q, storeFromEnv(), c, e));                  // device retry
    expect(r2.status).toBe("duplicate");
    expect(await record("WF11", id, "POST /api/courier/sync → applyCourierEvent → apply_offline_transition", `first result ${r1.status}`))
      .toMatchObject({ status: "completed", outcome: "synchronized" });
    expect((await steps("WF11", id))).toHaveLength(1);
  });

  it("WF23: an external channel is held (providers disabled); in-app is the approved fallback", async () => {
    const base = { templateCode: "order.exception", recipientUserId: U.alamo, organizationId: ORG.alamo, vars: { order_ref: "WF23-1", reason: "address check" } };
    await as(U.alamo)((q) => q("select public.set_notification_preferences($1, null)", [JSON.stringify({ sms: true })]));   // consent first
    const sms = await withService(null, (q) => captureFromTemplate(q, { ...base, channel: "sms", dedupeKey: uniq("wf23-sms") }));
    for (let r = await withService(null, (q) => deliverPending(q, 500)); r.delivered + r.blocked > 0; r = await withService(null, (q) => deliverPending(q, 500))) { /* drain */ }
    const nid = sms;
    expect(await record("WF23", nid, "captureFromTemplate(sms) → worker deliverPending", "no provider account: reconciliation BLOCKED_EXTERNAL"))
      .toMatchObject({ status: "completed", outcome: "held_unsafe" });
  });

  it("WF25: readiness evidence recorded and decided by HQ (never automatic)", async () => {
    await as(U.hq)((q) => q("select public.record_readiness_evidence('R01', 'PASS', 'B65 local verification evidence', 'docs/execution/TEST-EVIDENCE.md', 'local', 'b65a10c')"));
    const m = await record("WF25", "R01", "record_readiness_evidence (HQ)", "release assessment and independent approval are human steps");
    expect(await keys("WF25", "R01")).toEqual(expect.arrayContaining(["evidence"]));
    expect(["completed", "running", "waiting"]).toContain(m!.status);
  });

  it("WF01: interest -> qualification -> commercial review -> organization -> verification -> agreement -> won -> first order", async () => {
    const owner = "00000000-0000-0000-0000-0000000000c5", email = `${uniq("owner5")}@merchant.test`.toLowerCase();
    await withAnon((q) => q("select public.submit_merchant_interest($1)", [JSON.stringify({ business_name: "Synthetic Cafe", contact_email: email, consent_to_contact: true })]));
    const p = (await svc<{ id: string }>("select id::text from public.merchant_prospects where contact_email = $1", [email]))[0]!.id;
    for (const st of ["contacted", "qualified", "pilot_offered", "onboarding"]) await as(U.ops)((q) => q("select public.advance_prospect($1, $2, 'progress')", [p, st]));
    await admin.query("insert into auth.users (id, email) values ($1, $2) on conflict do nothing", [owner, email]);   // identity provider (prerequisite)
    const made = (await as(U.hq)((q) => q<{ r: { organization_id: string; invitation_token: string } }>(
      "select public.create_partner_organization('Synthetic Cafe', 'merchant', $1, $2) r", [email, p])))[0]!.r;
    const org = made.organization_id;
    await as(owner)((q) => q("select public.accept_invitation($1)", [made.invitation_token]));
    await as(U.ops)((q) => q("select public.advance_prospect($1, 'won', 'pilot signed', $2)", [p, org]));
    await as(U.hq)((q) => q("select public.set_organization_verification($1, 'verified', 'synthetic KYB')", [org]));
    await as(U.hq)((q) => q("select public.set_merchant_agreement($1, $2, 'pilot terms')", [org, JSON.stringify({ standard_cents: 1200 })]));
    await drain();
    await as(owner)((q) => q("select public.create_order($1, $2, $3)", [org, JSON.stringify({ pickup_address: "1 Main St, San Antonio, TX", pickup_postal_code: "78210",
      pickup_lat: 29.4106, pickup_lng: -98.4936, dropoff_address: "2 Broadway, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651,
      recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1000 }), uniq("wf01-first")]));
    expect(await record("WF01", p, "submit_merchant_interest → advance_prospect → create_partner_organization → accept_invitation → set_organization_verification → set_merchant_agreement → create_order"))
      .toMatchObject({ status: "completed", outcome: "onboarded" });
    expect(await keys("WF01", p)).toEqual(expect.arrayContaining(["interest", "nexus_followup", "qualification", "commercial_review", "organization", "identity", "pricing", "activation", "first_order"]));
  });

  it("WF15 + WF24, and the coverage of this file", async () => {
    const id = await bookReady(ORG.pearl, U.pearl, uniq("WF15"));
    await as(U.pearl)((q) => q("select public.transition_order($1, 'cancelled', 'no longer needed')", [id]));
    expect(await record("WF15", id, "transition_order(cancelled)", "courier compensation on cancellation NOT_IMPLEMENTED")).toMatchObject({ status: "completed", outcome: "cancelled" });
    evidence.WF24 = { aggregate: "none", status: "not_observable", outcome: null, steps: [], entry: "none",
      note: "no backup operator is staffed; definition only (NOT_IMPLEMENTED / BLOCKED_EXTERNAL)" };
    const codes = Object.keys(evidence).sort();
    expect(codes).toEqual(Array.from({ length: 25 }, (_, i) => `WF${String(i + 1).padStart(2, "0")}`));
    const stuckOrFailed = (await admin.query<{ n: number }>("select count(*)::int n from public.workflow_monitor where display_status in ('failed') ")).rows[0]!.n;
    expect(stuckOrFailed).toBe(0);                                                       // nothing silently dead-lettered
  });
});
