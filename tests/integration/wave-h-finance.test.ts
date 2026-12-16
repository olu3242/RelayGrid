import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { processBatch } from "@/server/worker";
import { SimulatedPaymentProvider, signWebhook } from "@/server/adapters/payments";
import { SimulatedProviderLedger, providerPull, runScheduledProviderReconciliation } from "@/server/services/provider-reconciliation";
import { POST as paymentsWebhook } from "@/app/api/webhooks/payments/route";
import { renderInvoiceHtml, type InvoiceDoc } from "@/domains/finance/invoice-document";
import { as, deliverOne, ORG, svc, U, uniq } from "./_flows";

/**
 * B80 from real entry points: delivered orders -> settle_order -> issue_merchant_invoice -> document -> payment via the
 * webhook -> collected on the invoice; provider pull reconciliation through the worker's scheduled job against the
 * simulated provider's own ledger. Fixtures establish prerequisites only (delivery times are backdated where noted).
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const secret = "whsec_" + "f".repeat(26);
const webhook = async (body: object) => {
  const raw = JSON.stringify(body);
  const r = await paymentsWebhook(new NextRequest("http://local/api/webhooks/payments", { method: "POST", body: raw, headers: { "x-relaygrid-signature": signWebhook(raw, secret) } }));
  return { status: r.status, body: await r.json() as { status: string; state?: string } };
};
const pay = (e: ReturnType<SimulatedPaymentProvider["capture"]>) => ({ id: e.id, type: e.type, intent_id: e.intentId, to: e.to, amount_cents: e.amountCents, provider_ref: e.providerRef });
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };
const chicagoToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const evidence: Record<string, unknown> = {};

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/finance-operations.json", JSON.stringify({ batch: "B80", generated_by: "tests/integration/wave-h-finance.test.ts",
    environment: "local disposable database (VERIFIED_LOCAL at most); simulated payment provider only (BLK-003), no money moves", ...evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B80 merchant invoices from settled deliveries", () => {
  it("settle -> invoice (numbered, lines from the ledger, WF16 invoice step) -> document access -> payment collected via the webhook", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = secret;
    try {
      const a = await deliverOne(ORG.pearl, U.pearl, uniq("B80-INV"));
      const b = await deliverOne(ORG.pearl, U.pearl, uniq("B80-INV"));
      for (const o of [a.id, b.id]) await as(U.fin)((q) => q("select public.settle_order($1)", [o]));
      const price = async (o: string) => (await svc<{ p: number }>("select quoted_price_cents p from public.delivery_orders where id = $1", [o]))[0]!.p;
      const today = chicagoToday();
      const inv = (await as(U.fin)((q) => q<{ id: string }>("select public.issue_merchant_invoice($1, $2::date, $2::date, 15)::text id", [ORG.pearl, today])))[0]!.id;
      const lines = await svc<{ order_id: string; amount_cents: string }>("select order_id::text, amount_cents::text from public.merchant_invoice_lines where invoice_id = $1", [inv]);
      for (const o of [a.id, b.id]) expect(lines.find((l) => l.order_id === o)?.amount_cents).toBe(String(await price(o)));
      const [head] = await svc<{ invoice_number: string; total_cents: string; status: string }>("select invoice_number, total_cents::text, status from public.merchant_invoices where id = $1", [inv]);
      expect(head!.invoice_number).toMatch(/^INV-\d{6}-[0-9A-F]{6}-\d{4}$/);
      expect(Number(head!.total_cents)).toBe(lines.reduce((s, l) => s + Number(l.amount_cents), 0));
      // WF16: the invoice is recorded on each order's workflow (trigger -> wf_signal), not inserted by this test
      for (const o of [a.id, b.id]) {
        const steps = await svc<{ step_key: string }>(`select s.step_key from public.workflow_step_runs s join public.workflow_instances w on w.id = s.instance_id
          where w.definition_code = 'WF16' and w.aggregate_id = $1`, [o]);
        expect(steps.map((s) => s.step_key)).toEqual(expect.arrayContaining(["charges", "invoice"]));
      }
      // document: the merchant owner can read it; another merchant gets not found
      const doc = (await as(U.pearl)((q) => q<{ d: InvoiceDoc }>("select public.merchant_invoice_document($1) d", [inv])))[0]!.d;
      expect(renderInvoiceHtml(doc)).toContain(head!.invoice_number);
      await expect(as(U.alamoOwner)((q) => q("select public.merchant_invoice_document($1)", [inv]))).rejects.toThrow(/invoice not found/);
      // payment arrives through the provider webhook; collections apply to the invoice
      const amt = await price(a.id);
      const intent = (await withService(null, (q) => q<{ id: string }>("select public.create_payment_intent($1, $2, $3, $4)::text id", [ORG.pearl, a.id, amt, uniq("pi-b80")])))[0]!.id;
      const sim = new SimulatedPaymentProvider();
      for (const e of [sim.authorize(intent, amt), sim.capture(intent, amt)]) expect((await webhook(pay(e))).status).toBe(200);
      const [rec] = await svc<{ collected_cents: string; outstanding_cents: string; aging_bucket: string }>(
        "select collected_cents::text, outstanding_cents::text, aging_bucket from public.merchant_receivables where invoice_id = $1", [inv]);
      expect(Number(rec!.collected_cents)).toBe(amt);
      expect(Number(rec!.outstanding_cents)).toBe(Number(head!.total_cents) - amt);
      expect(rec!.aging_bucket).toBe("current");
      await expect(as(U.fin)((q) => q("select public.issue_merchant_invoice($1, $2::date, $2::date, 15)", [ORG.pearl, today]))).resolves.toBeTruthy();   // idempotent per period
      evidence.invoice = { number: head!.invoice_number, lines: lines.length, total_cents: Number(head!.total_cents), collected_cents: amt, wf16_invoice_step: true };
    } finally { delete process.env.PAYMENTS_WEBHOOK_SECRET; }
  });
});

describe("B80 provider pull reconciliation (scheduled job, simulated provider ledger)", () => {
  it("missing, duplicate, delayed and mismatched provider transactions become findings and finance interventions; matches do not", async () => {
    process.env.PAYMENTS_WEBHOOK_SECRET = secret;
    try {
      const { id } = await deliverOne(ORG.alamo, U.alamo, uniq("B80-REC"));
      const intent = (await withService(null, (q) => q<{ id: string }>("select public.create_payment_intent($1, $2, 3000, $3)::text id", [ORG.alamo, id, uniq("pi-rec")])))[0]!.id;
      const sim = new SimulatedPaymentProvider(), hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
      // the provider's side: what it says happened, and when
      const issued = await withService(null, async (q) => {
        const l = new SimulatedProviderLedger(q);
        return {
          auth: await l.issue(sim.authorize(intent, 3000), hoursAgo(5)),
          capture: await l.issue(sim.capture(intent, 3000), hoursAgo(4)),
          doubleCapture: await l.issue({ ...sim.capture(intent, 3000), id: `sim_${intent}_capture_retry` }, hoursAgo(4)),
          refund: await l.issue(sim.refund(intent, 500, 1, false), hoursAgo(3)),
          lateRefund: await l.issue(sim.refund(intent, 100, 2, false), hoursAgo(2)),
        };
      });
      // what we received: the authorization (on time), the capture with a different amount, the refund never arrives
      expect((await webhook(pay(sim.authorize(intent, 3000)))).body.status).toBe("applied");
      expect((await webhook({ ...pay(sim.capture(intent, 3000)), amount_cents: 2900 })).body.status).toBe("applied");
      await admin.query("update public.provider_event_inbox set received_at = now() - interval '5 hours' where provider_event_id = $1", [issued.auth.id]);   // delivery time (prerequisite)
      // the second partial refund arrives two hours after the provider sent it (delayed)
      expect((await webhook(pay(sim.refund(intent, 100, 2, false)))).body.status).toBe("applied");
      // the worker's scheduled job (tomorrow's run key at local noon, so an earlier tick today does not make it "already done")
      const at = new Date(Date.now() + 24 * 3_600_000); at.setUTCHours(18, 0, 0, 0);            // 12:00 CST / 13:00 CDT, after the 06:00 local run time
      const r = await runScheduledProviderReconciliation("itest-b80", at);
      expect(r && "run" in r).toBe(true);
      const kind = async (txn: string) => (await svc<{ kind: string }>("select kind from public.provider_reconciliation_findings where provider_txn_id = $1", [txn])).map((x) => x.kind);
      expect(await kind(issued.refund.id)).toEqual(["missing"]);
      expect(await kind(issued.doubleCapture.id)).toEqual(["duplicate"]);
      expect(await kind(issued.capture.id)).toEqual(["mismatched"]);
      expect(await kind(issued.auth.id)).toEqual([]);                                          // delivered on time, same amount
      expect(await kind(issued.lateRefund.id)).toEqual(["delayed"]);
      const [job] = await svc<{ status: string }>("select status from public.scheduled_job_runs where job = 'provider_reconciliation' order by updated_at desc limit 1");
      expect(job!.status).toBe("succeeded");
      // payment state is untouched by reconciliation
      expect((await svc<{ captured_cents: number; refunded_cents: number }>("select captured_cents, refunded_cents from public.payment_intents where id = $1", [intent]))[0])
        .toEqual({ captured_cents: 2900, refunded_cents: 100 });
      // findings are evented and owned by finance in the intervention queue
      await drain();
      await as(U.hq)((q) => q("select public.refresh_interventions()"));
      const open = await svc<{ owner_role: string; entity_id: string }>("select owner_role, entity_id from public.interventions where source = 'provider_recon' and status <> 'resolved'");
      expect(open.length).toBeGreaterThanOrEqual(3);
      expect(new Set(open.map((o) => o.owner_role))).toEqual(new Set(["finance"]));
      // finance resolves one with a note; the next refresh closes its intervention
      const [f] = await svc<{ id: string }>("select id::text from public.provider_reconciliation_findings where provider_txn_id = $1", [issued.refund.id]);
      await as(U.fin)((q) => q("select public.resolve_provider_finding($1, 'refund confirmed with provider support')", [f!.id]));
      await as(U.hq)((q) => q("select public.refresh_interventions()"));
      expect((await svc("select 1 from public.interventions where source = 'provider_recon' and entity_id = $1 and status <> 'resolved'", [f!.id])).length).toBe(0);
      // unsupported providers and currencies fail explicitly
      await withService(null, async (q) => {
        expect(() => providerPull("stripe", q)).toThrow(/not integrated \(BLK-003\)/);
        await expect(new SimulatedProviderLedger(q).issue(sim.capture(intent, 100), new Date(), "EUR")).rejects.toThrow(/EUR is not supported/);
      });
      await expect(as(U.alamoOwner)((q) => q("select public.reconcile_provider_transactions('simulated', now() - interval '1 day', now(), '[]', 'manual')"))).rejects.toThrow(/finance only/);
      evidence.provider_reconciliation = { result: r, findings: { missing: issued.refund.id, duplicate: issued.doubleCapture.id, mismatched: issued.capture.id, delayed: issued.lateRefund.id },
        scheduled_job: job!.status, interventions_opened: open.length };
    } finally { delete process.env.PAYMENTS_WEBHOOK_SECRET; }
  });
});
