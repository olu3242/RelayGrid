import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { SimulatedPaymentProvider, SimulatedScreeningProvider, signWebhook } from "@/server/adapters/payments";
import { POST as paymentsWebhook } from "@/app/api/webhooks/payments/route";
import { as, deliverOne, ORG, svc, U, uniq } from "./_flows";

/**
 * B66 — financial callback edge cases through the signed webhook route (simulated provider; live payments disabled).
 * Every event goes through POST /api/webhooks/payments exactly as a provider would send it. Evidence (no secrets):
 * docs/execution/evidence/provider-callbacks.json.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const SECRET = "whsec_" + "b".repeat(26);
const sim = new SimulatedPaymentProvider();
type Body = { id: string; type: string; intent_id?: string; payout_id?: string; to: string; amount_cents?: number; provider_ref?: string };
const post = async (b: Body, at = Date.now()) => {
  const raw = JSON.stringify(b);
  const res = await paymentsWebhook(new NextRequest("http://local/api/webhooks/payments", { method: "POST", body: raw, headers: { "x-relaygrid-signature": signWebhook(raw, SECRET, at) } }));
  return { http: res.status, body: (await res.json()) as { status?: string; state?: string; reason?: string; replayed?: number; error?: string } };
};
const pay = (e: ReturnType<SimulatedPaymentProvider["capture"]>): Body => ({ id: e.id, type: e.type, intent_id: e.intentId, to: e.to, amount_cents: e.amountCents, provider_ref: e.providerRef });
const intent = async (amount = 2000) => (await svc<{ id: string }>("select public.create_payment_intent($1, null, $2, $3)::text id", [ORG.alamo, amount, uniq("pi")]))[0]!.id;
const state = async (id: string) => (await svc<{ status: string; captured_cents: number; refunded_cents: number }>("select status, captured_cents, refunded_cents from public.payment_intents where id = $1", [id]))[0]!;
const entries = async (id: string) => (await admin.query<{ kind: string; account: string; amount: number }>(
  `select e.kind, l.account_code account, l.amount_cents::int amount from public.journal_entries e join public.journal_lines l on l.entry_id = e.id
    where e.idempotency_key like $1 order by e.posted_at, e.id, l.account_code`, [`payment_intent:${id}:%`])).rows;
const balance = async (id: string, acct: string) => (await entries(id)).filter((x) => x.account === acct).reduce((s, x) => s + x.amount, 0);
const queue = async (id: string) => (await admin.query<{ kind: string; detail: string }>("select kind, detail from public.payment_reconciliation_queue where target_id = $1", [id])).rows;
const evidence: Record<string, unknown> = {};

beforeAll(() => { process.env.PAYMENTS_WEBHOOK_SECRET = SECRET; });
afterAll(async () => {
  delete process.env.PAYMENTS_WEBHOOK_SECRET;
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/provider-callbacks.json", JSON.stringify({
    generated_by: "tests/integration/wave-g-provider-callbacks.test.ts", provider: "simulated (no live payment or payout)", environment: "local disposable database",
    cases: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B66 provider callbacks through the webhook route", () => {
  it("duplicate callbacks: one state change, one journal entry", async () => {
    const i = await intent();
    await post(pay(sim.authorize(i, 2000)));
    const a = await post(pay(sim.capture(i, 2000))), b = await post(pay(sim.capture(i, 2000)));
    expect([a.http, a.body.status, b.http, b.body.status]).toEqual([200, "applied", 200, "duplicate"]);
    expect((await entries(i)).filter((x) => x.kind === "payment_received")).toHaveLength(2);       // two lines, one entry
    expect(await balance(i, "1200")).toBe(2000);
    evidence.duplicate = { first: a.body.status, second: b.body.status, processor_receivable_cents: 2000 };
  });

  it("out-of-order: capture before authorization is parked, then replayed when the authorization arrives", async () => {
    const i = await intent();
    const early = await post(pay(sim.capture(i, 2000)));
    expect([early.http, early.body.status]).toEqual([202, "parked"]);
    expect((await state(i)).status).toBe("PENDING");
    expect(await queue(i)).toEqual([{ kind: "provider_event", detail: "parked" }]);
    const auth = await post(pay(sim.authorize(i, 2000)));
    expect(auth.body).toMatchObject({ status: "applied", state: "CAPTURED", replayed: 1 });
    expect(await state(i)).toMatchObject({ status: "CAPTURED", captured_cents: 2000 });
    expect(await queue(i)).toEqual([]);
    evidence.out_of_order = { early: early.body.status, after_predecessor: auth.body };
  });

  it("delayed callbacks: a stale signature is refused unrecorded (the provider re-signs on retry); a late event after the final state is a mismatch", async () => {
    const i = await intent();
    const stale = await post(pay(sim.authorize(i, 2000)), Date.now() - 10 * 60_000);
    expect([stale.http, stale.body.error]).toEqual([400, "stale"]);
    expect((await admin.query("select 1 from public.provider_event_inbox where target_id = $1", [i])).rowCount).toBe(0);
    await post(pay(sim.authorize(i, 2000))); await post(pay(sim.capture(i, 2000)));
    await svc("select public.reconcile_payment_intent($1, $2)", [i, JSON.stringify({ status: "CAPTURED", captured_cents: 2000, refunded_cents: 0 })]);
    const late = await post(pay(sim.refund(i, 500, 1, false)));
    expect([late.http, late.body.status]).toEqual([202, "mismatch"]);
    expect((await state(i)).status).toBe("RECONCILED");
    expect(await queue(i)).toEqual([{ kind: "provider_event", detail: "mismatch" }]);
    evidence.delayed = { stale_signature: stale.http, after_reconciliation: late.body.status };
  });

  it("failed payment: no ledger effect; a later capture contradicts it and is recorded as a mismatch", async () => {
    const i = await intent();
    expect((await post(pay(sim.authorize(i, 2000, { decline: true })))).body.state).toBe("FAILED");
    const cap = await post(pay(sim.capture(i, 2000)));
    expect(cap.body.status).toBe("mismatch");
    expect(await entries(i)).toEqual([]);
    evidence.failed_payment = { state: "FAILED", later_capture: cap.body.status, journal_entries: 0 };
  });

  it("unknown payment state: recorded as rejected and queued, state untouched", async () => {
    const i = await intent();
    await post(pay(sim.authorize(i, 2000)));
    const u = await post({ id: uniq("evt_unknown"), type: "payment.settling", intent_id: i, to: "SETTLING" });
    expect([u.http, u.body.status]).toEqual([202, "rejected"]);
    expect((await state(i)).status).toBe("AUTHORIZED");
    expect(await queue(i)).toEqual([{ kind: "provider_event", detail: "rejected" }]);
    evidence.unknown_state = u.body;
  });

  it("partial refunds sum to a full refund; over-refunds are refused with no effect; a refund reversal restores the capture", async () => {
    const i = await intent();
    await post(pay(sim.authorize(i, 2000))); await post(pay(sim.capture(i, 2000)));
    expect((await post(pay(sim.refund(i, 500, 1, false)))).body.state).toBe("PARTIALLY_REFUNDED");
    expect((await post(pay(sim.refund(i, 700, 2, false)))).body.state).toBe("PARTIALLY_REFUNDED");
    const over = await post(pay(sim.refund(i, 900, 3, false)));
    expect(over.body.status).toBe("rejected");
    expect((await state(i)).refunded_cents).toBe(1200);
    const rev = await post({ id: uniq("evt_rev"), type: "refund.reversed", intent_id: i, to: "REFUND_REVERSED", amount_cents: 700 });
    expect(rev.body).toMatchObject({ status: "applied", state: "PARTIALLY_REFUNDED" });
    expect(await state(i)).toMatchObject({ refunded_cents: 500 });
    expect(await balance(i, "1200")).toBe(2000 - 500);
    expect((await post(pay(sim.refund(i, 1500, 4, true)))).body.state).toBe("REFUNDED");
    expect(await balance(i, "1200")).toBe(0);
    const tooMuch = await post({ id: uniq("evt_rev"), type: "refund.reversed", intent_id: i, to: "REFUND_REVERSED", amount_cents: 2500 });
    expect(tooMuch.body.status).toBe("rejected");
    evidence.refunds = { partials: [500, 700], over_refund: over.body.status, reversal: rev.body.state, final: "REFUNDED", processor_receivable_cents: 0 };
  });

  it("disputed delivery: funds held (no posting) and queued; the outcome moves the money", async () => {
    const i = await intent();
    await post(pay(sim.authorize(i, 2000))); await post(pay(sim.capture(i, 2000)));
    const before = (await entries(i)).length;
    expect((await post(pay(sim.dispute(i)))).body.state).toBe("DISPUTED");
    expect((await entries(i)).length).toBe(before);
    expect(await queue(i)).toEqual([{ kind: "open_dispute", detail: "DISPUTED" }]);
    expect((await post({ id: uniq("evt_dw"), type: "dispute.won", intent_id: i, to: "CAPTURED" })).body.state).toBe("CAPTURED");
    expect(await queue(i)).toEqual([]);
    expect(await balance(i, "1200")).toBe(2000);
    evidence.dispute = { held_postings: 0, outcome: "won -> CAPTURED" };
  });

  it("reconciliation: a mismatch is recorded and evented without changing state; a match settles processor funds to cash", async () => {
    const i = await intent();
    await post(pay(sim.authorize(i, 2000))); await post(pay(sim.capture(i, 2000)));
    const bad = (await svc<{ r: { reconciled: boolean; differences: Record<string, unknown> } }>("select public.reconcile_payment_intent($1, $2) r",
      [i, JSON.stringify({ status: "CAPTURED", captured_cents: 1900, refunded_cents: 0 })]))[0]!.r;
    expect(bad.reconciled).toBe(false);
    expect(bad.differences).toEqual({ captured_cents: [2000, 1900] });
    expect((await state(i)).status).toBe("CAPTURED");
    expect((await admin.query("select 1 from app_private.outbox where topic = 'payment.reconciliation_mismatch' and aggregate_id = $1", [i])).rowCount).toBe(1);
    await expect(as(U.ops)((q) => q("select public.reconcile_payment_intent($1, '{}')", [i]))).rejects.toThrow(/finance only/);
    const ok = (await as(U.fin)((q) => q<{ r: { reconciled: boolean; state: string } }>("select public.reconcile_payment_intent($1, $2) r",
      [i, JSON.stringify({ status: "CAPTURED", captured_cents: 2000, refunded_cents: 0 })])))[0]!.r;
    expect(ok).toEqual({ reconciled: true, state: "RECONCILED" });
    expect(await balance(i, "1200")).toBe(0);
    expect(await balance(i, "1000")).toBe(2000);
    evidence.reconciliation = { mismatch: bad.differences, match: ok.state, cash_cents: 2000 };
  });

  it("payouts: pending payout queued, failed payout keeps earned pay recorded, duplicate settlement has one effect", async () => {
    const { id, route } = await deliverOne(ORG.alamo, U.alamo, uniq("B66-PO"));
    await as(U.fin)((q) => q("select public.settle_order($1)", [id]));
    const owed = async () => -Number((await admin.query<{ s: string }>("select coalesce(sum(amount_cents),0) s from public.journal_lines where account_code in ('2000','2300') and courier_user_id = $1", [route.courier])).rows[0]!.s);
    const earned = await owed();
    expect(earned).toBeGreaterThanOrEqual(route.payCents);
    const po = (await as(U.fin)((q) => q<{ id: string }>("select public.create_payout_instruction($1, $2, null, $3)::text id", [route.courier, route.payCents, uniq("po")])))[0]!.id;
    const check = (await as(route.courier)((q) => q<{ id: string }>("select public.request_screening(true, 'consent-v1')::text id")))[0]!.id;
    const r = new SimulatedScreeningProvider().result(check);
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
    await as(U.fin)(async (q) => { await q("select public.release_payout_hold($1)", [po]).catch(() => null); await q("select public.approve_payout($1)", [po]); });
    const sub = sim.submitPayout(po);
    expect((await post({ id: sub.id, type: sub.type, payout_id: po, to: sub.to })).body.state).toBe("SUBMITTED");
    await admin.query("update public.payout_instructions set updated_at = now() - interval '25 hours' where id = $1", [po]);   // time passes (prerequisite)
    expect(await queue(po)).toEqual([{ kind: "pending_payout", detail: "SUBMITTED" }]);
    const early = await post({ id: uniq("evt_po_rec"), type: "payout.reconciled", payout_id: po, to: "RECONCILED" });
    expect(early.body.status).toBe("parked");                                                    // RECONCILED before PAID/FAILED
    const fail = sim.settlePayout(po, true);
    expect((await post({ id: fail.id, type: fail.type, payout_id: po, to: fail.to })).body.state).toBe("FAILED");
    expect(await owed()).toBe(earned);                                                           // earned pay is still owed
    expect((await admin.query("select 1 from public.journal_entries where idempotency_key = $1", [`payout_instruction:${po}`])).rowCount).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    const b1 = (await as(U.fin)((q) => q<{ b: string }>("select public.run_settlement_batch($1, $1)::text b", [today])))[0]!.b;
    const b2 = (await as(U.fin)((q) => q<{ b: string }>("select public.run_settlement_batch($1, $1)::text b", [today])))[0]!.b;
    expect(b2).toBe(b1);
    const perCourier = (await admin.query<{ n: number }>("select count(*)::int n from public.payout_instructions where settlement_batch_id = $1 group by courier_user_id, payable_account having count(*) > 1", [b1])).rowCount;
    expect(perCourier).toBe(0);
    evidence.payouts = { pending_queued: true, early_reconciled: early.body.status, failed_keeps_owed_cents: earned, duplicate_batch_same_id: b1 === b2 };
  });

  it("statements and exports: a merchant sees provider receipts as labelled simulated credits; the accounting export carries them", async () => {
    const i = await intent(1234);
    await post(pay(sim.authorize(i, 1234))); await post(pay(sim.capture(i, 1234)));
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const st = (await as(U.alamoOwner)((q) => q<{ s: { lines: { kind: string; credit_cents: number; simulated: boolean }[]; any_simulated: boolean } }>(
      "select public.merchant_statement($1, $2::date - 1, $2::date) s", [ORG.alamo, today])))[0]!.s;
    const receipt = st.lines.filter((l) => l.kind === "payment_received" && l.credit_cents === 1234);
    expect(receipt.length).toBeGreaterThanOrEqual(1);
    expect(receipt.every((l) => l.simulated) && st.any_simulated).toBe(true);
    await expect(as(U.pearl)((q) => q("select public.merchant_statement($1, $2::date - 1, $2::date)", [ORG.alamo, today]))).rejects.toThrow(/statements are available/);
    const rows = await as(U.fin)((q) => q<{ entry_kind: string; account_code: string; debit_cents: string; credit_cents: string; simulated: boolean }>(
      "select * from public.export_journal($1::date - 1, $1::date) where entry_kind = 'payment_received'", [today]));
    const mine = rows.filter((r) => r.entry_kind === "payment_received" && (Number(r.debit_cents) === 1234 || Number(r.credit_cents) === 1234));
    expect(mine.map((r) => r.account_code).sort()).toEqual(expect.arrayContaining(["1100", "1200"]));
    expect(mine.every((r) => r.simulated)).toBe(true);
    evidence.statements = { merchant_statement_receipt_simulated: true, export_rows_simulated: true, fleet_statement: "NOT_IMPLEMENTED (L24)" };
  });

  it("ledger invariants: every entry balances, posted lines are immutable, the trial balance is zero", async () => {
    const unbalanced = (await admin.query("select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0")).rowCount;
    expect(unbalanced).toBe(0);
    await expect(admin.query("update public.journal_lines set amount_cents = amount_cents + 1 where entry_id = (select id from public.journal_entries limit 1)")).rejects.toThrow();
    const tb = await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"));
    expect(tb.reduce((s, x) => s + Number(x.balance_cents), 0)).toBe(0);
    evidence.invariants = { unbalanced_entries: 0, immutable_lines: true, trial_balance_cents: 0 };
  });
});
