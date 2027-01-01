import { asUser } from "../auth";
import { withService, type Q } from "../db";
import { checkrTestFromEnv } from "../adapters/checkr-test";
import { ProviderError } from "../adapters/provider-http";
import { stripeTestFromEnv, type TestEvent } from "../adapters/stripe-test";
import type { ReconResult } from "./provider-reconciliation";

const site = () => (process.env.AUTH_SITE_URL ?? "").replace(/\/+$/, "");
const need = <T>(x: T | null, what: string): T => { if (!x) throw new Error(`${what} is not connected yet.`); return x; };

/** B111: the merchant's own request decides the amount in the database; the provider only gets that number and the invoice number. */
export async function startInvoicePayment(invoice: string): Promise<string> {
  const stripe = need(stripeTestFromEnv(), "Card payment");
  const p = await asUser(async (q) => (await q<{ p: { id: string; amount_cents: number; invoice_number: string; started_at: string } }>("select public.begin_invoice_payment($1) p", [invoice]))[0]!.p);
  const attach = (ref: string | null) => withService(null, (q) => q("select public.attach_invoice_session($1, $2)", [p.id, ref]));
  try {
    const s = await stripe.checkout({ id: p.id, amountCents: p.amount_cents, invoiceNumber: p.invoice_number, startedAt: new Date(p.started_at), returnUrl: `${site()}/app/merchant` });
    await attach(s.ref);
    return s.url;
  } catch (e) {
    if (e instanceof ProviderError && !e.retry) await attach(null);        // refused for good: the next click starts a new payment
    throw e;
  }
}

/** B112: consent is already recorded by the courier; this orders the test check and returns the provider's own page. */
export async function startTestScreening(checkId: string): Promise<string> {
  const checkr = need(checkrTestFromEnv(), "Screening");
  const [c] = await asUser((q) => q<{ ref: string | null }>("select provider_ref ref from public.screening_checks where id = $1 and status = 'REQUESTED' and courier_user_id = (select auth.uid())", [checkId]));
  if (!c) throw new Error("There is no open screening request.");
  const ref = c.ref ?? await checkr.candidate(checkId);
  if (!c.ref) await withService(null, (q) => q("select public.attach_screening($1, $2)", [checkId, ref]));
  return checkr.invite(ref);
}

export async function startPayoutSetup(courier: string): Promise<string> {
  const stripe = need(stripeTestFromEnv(), "Payouts");
  const [a] = await asUser((q) => q<{ ref: string }>("select account_ref ref from public.courier_payout_accounts where courier_user_id = $1", [courier]));
  const ref = a?.ref ?? await withService(null, async (q) => (await q<{ r: string }>("select public.save_payout_account($1, $2) r", [courier, await stripe.createAccount(courier)]))[0]!.r);
  return stripe.accountLink(ref, `${site()}/app/courier`);
}

/** Approved payouts only. The provider's own event marks them paid; a lost answer is asked again with the same key. */
export async function submitTestPayouts(): Promise<{ sent: number; failed: number }> {
  const due = await withService(null, (q) => q<{ id: string; amount_cents: number; account_ref: string; attempt: number; asked_before: boolean }>("select * from public.due_test_payouts()"));
  const out = { sent: 0, failed: 0 };
  if (!due.length) return out;
  const stripe = need(stripeTestFromEnv(), "Payouts");
  let later: Error | null = null;
  for (const p of due) {
    const record = (ref: string | null, error: string | null) => withService(null, (q) => q("select public.record_test_payout($1, $2, $3, $4)", [p.id, ref, error, p.attempt]));
    try {
      // B118: after a lost answer the provider is asked what it has before anything is sent, so one payout is never paid twice
      const made = p.asked_before ? await stripe.findTransfer(p.id) : null;
      if (made && made.amountCents !== p.amount_cents) { await record(null, `the provider already has transfer ${made.id} of a different amount; check it before sending again`); out.failed++; continue; }
      await record(made?.id ?? await stripe.transfer({ id: p.id, attempt: p.attempt, amountCents: p.amount_cents, account: p.account_ref }), null); out.sent++;
    }
    catch (e) { if (e instanceof ProviderError && !e.retry) { await record(null, e.message); out.failed++; } else later = e as Error; }
  }
  if (later) throw later;
  return out;
}

/** One signed provider event. 409 asks the provider to send it again later; anything recorded is never retried. */
export async function receiveTestEvent(e: TestEvent | null): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!e) return { status: 200, body: { received: true, status: "ignored" } };
  const r = await withService(null, async (q) => (await q<{ r: { status: string; reason?: string } }>("select public.receive_test_event($1) r", [JSON.stringify(e)]))[0]!.r);
  return { status: r.status === "retry" ? 409 : r.status === "mismatch" ? 202 : 200, body: { received: r.status !== "retry", ...r } };
}

/** B119: compare our records with the provider's own list, as the worker or as the signed-in finance user. */
export async function compareWithTestProvider(as: <T>(fn: (q: Q) => Promise<T>) => Promise<T>, from: Date, to: Date, source: "manual" | "scheduled", runKey: string | null = null): Promise<ReconResult> {
  const items = await need(stripeTestFromEnv(), "The payment provider").listActivity(from, to);
  return (await as((q) => q<{ r: ReconResult }>("select public.reconcile_test_provider($1, $2, $3, $4, $5) r", [from, to, JSON.stringify(items), source, runKey])))[0]!.r;
}

/** Once a day while a test-money switch is on. A failure is retried later, then handed to finance, like the simulated provider's. */
export async function runTestProviderComparison(now = new Date()): Promise<ReconResult | null> {
  const due = (await withService(null, (q) => q<{ d: { due: boolean; run_key: string; from: string; to: string } }>("select public.test_recon_due($1) d", [now])))[0]!.d;
  if (!due.due) return null;
  try { return await compareWithTestProvider((fn) => withService(null, fn), new Date(due.from), new Date(due.to), "scheduled", due.run_key); }
  catch (e) { await withService(null, (q) => q("select public.provider_recon_failed($1, $2, $3)", [due.run_key, (e as Error).message, now])); throw e; }
}

/** Finance decides that a payment the provider has is ours; the normal receiver records it, and only then is the difference closed. */
export async function applyProviderFinding(id: string): Promise<string> {
  const e = await asUser(async (q) => (await q<{ e: TestEvent }>("select public.provider_finding_event($1) e", [id]))[0]!.e);
  const r = await receiveTestEvent(e), status = String(r.body.status ?? "");
  if (r.status !== 200 || status === "ignored") throw new Error(`It could not be recorded (${String(r.body.reason ?? status)}). Check it at the provider.`);
  await asUser((q) => q("select public.resolve_provider_finding($1, $2)", [id, "recorded from the provider's list"]));
  return "Recorded from the provider's list.";
}
