import { createHmac, timingSafeEqual } from "node:crypto";
import { callProvider, form, ProviderError, providerUrl, type Env, type FetchLike } from "./provider-http";
import type { WebhookCheck } from "./payments";

/**
 * B111/B112: Stripe in TEST mode only. A live key is refused here, a live event is refused by the webhook, and the database
 * accepts no other provider, so no setting can move real money.
 */
export const STRIPE_ENV = ["STRIPE_TEST_SECRET_KEY", "STRIPE_TEST_WEBHOOK_SECRET", "AUTH_SITE_URL"];
export function stripeTestFromEnv(env: Env = process.env, fetcher?: FetchLike): StripeTest | null {
  const key = env.STRIPE_TEST_SECRET_KEY;
  if (!key) return null;
  if (!/^(sk|rk)_test_/.test(key)) throw new Error("STRIPE_TEST_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_)");
  return new StripeTest(key, providerUrl(env, "STRIPE_API_URL", "https://api.stripe.com"), fetcher);
}

export class StripeTest {
  constructor(private key: string, private url: string, private fetcher?: FetchLike) {}
  private post = (path: string, body: Record<string, string | number | boolean>, idempotencyKey?: string) => this.call("POST", path, form(body), idempotencyKey);
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: URLSearchParams, idempotencyKey?: string) {
    const r = await callProvider("the payment provider", `${this.url}/v1/${path}`, { method, body,
      headers: { authorization: `Bearer ${this.key}`, "content-type": "application/x-www-form-urlencoded", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) } }, this.fetcher);
    if (r.livemode === true) throw new Error("the payment provider answered in live mode; nothing was recorded");
    return r;
  }
  /** One hosted payment page per payment; asking again for the same payment returns the same page. */
  async checkout(p: { id: string; amountCents: number; invoiceNumber: string; startedAt: Date; returnUrl: string }) {
    const r = await this.post("checkout/sessions", { mode: "payment", "payment_method_types[0]": "card", "line_items[0][quantity]": 1,
      "line_items[0][price_data][currency]": "usd", "line_items[0][price_data][unit_amount]": p.amountCents, "line_items[0][price_data][product_data][name]": `Ziplogistics invoice ${p.invoiceNumber}`,
      "metadata[invoice_payment_id]": p.id, "payment_intent_data[metadata][invoice_payment_id]": p.id, success_url: `${p.returnUrl}?paid=1`, cancel_url: p.returnUrl,
      expires_at: Math.floor(p.startedAt.getTime() / 1000) + 3600 }, `invoice_payment:${p.id}`);
    return { ref: String(r.id), url: String(r.url) };
  }
  /** An account the provider itself verifies. Our courier number is the only thing sent: name and bank details are typed there. */
  async createAccount(courier: string) {
    return String((await this.post("accounts", { country: "US", "controller[stripe_dashboard][type]": "express", "controller[fees][payer]": "application", "controller[losses][payments]": "application",
      "capabilities[transfers][requested]": true, "metadata[courier_id]": courier }, `payout_account:${courier}`)).id);
  }
  async accountLink(account: string, returnUrl: string) {
    return String((await this.post("account_links", { account, type: "account_onboarding", refresh_url: returnUrl, return_url: returnUrl })).url);
  }
  async transfer(p: { id: string; attempt: number; amountCents: number; account: string }) {
    return String((await this.post("transfers", { amount: p.amountCents, currency: "usd", destination: p.account, transfer_group: p.id, "metadata[payout_id]": p.id }, `payout:${p.id}:${p.attempt}`)).id);
  }
  /** B118: a transfer an earlier request may have made. One that was fully taken back does not count. */
  async findTransfer(payout: string): Promise<{ id: string; amountCents: number } | null> {
    const r = await this.call("GET", `transfers?${form({ transfer_group: payout, limit: 100 })}`);
    const t = ((r.data ?? []) as Listed[]).find((x) => x.reversed !== true);
    return t ? { id: t.id, amountCents: t.amount } : null;
  }
  /** B118: the account and the details typed there. Already gone counts as done; money still in it is refused by the provider. */
  async deleteAccount(account: string): Promise<"deleted" | "already_absent"> {
    try { await this.call("DELETE", `accounts/${encodeURIComponent(account)}`); return "deleted"; }
    catch (e) { if (e instanceof ProviderError && (e.code === "resource_missing" || e.code === "account_invalid")) return "already_absent"; throw e; }
  }
  /** B119: everything the provider lists for a period. A list cut short would look like missing money, so too many is an error. */
  async listActivity(from: Date, to: Date): Promise<ProviderItem[]> {
    const pages = async (path: string) => {
      const all: Listed[] = [];
      for (let after = "", n = 0; ; n++) {
        if (n === 50) throw new Error("too many records to compare in one run; choose a shorter period");
        const r = await this.call("GET", `${path}?${form({ "created[gte]": Math.floor(from.getTime() / 1000), "created[lte]": Math.floor(to.getTime() / 1000), limit: 100, ...(after ? { starting_after: after } : {}) })}`);
        if (!Array.isArray(r.data)) throw new Error("the payment provider sent an answer without a list");
        all.push(...(r.data as Listed[]));
        if (!r.has_more || !r.data.length) return all;
        after = all.at(-1)!.id;
      }
    };
    const [charges, transfers] = await Promise.all([pages("charges"), pages("transfers")]);
    const at = (x: Listed) => new Date(x.created * 1000).toISOString(), intent = (x: Listed) => (typeof x.payment_intent === "string" ? x.payment_intent : x.payment_intent?.id) ?? null;
    return [...charges.filter((x) => x.status === "succeeded").map((x) => ({ type: "charge" as const, id: x.id, payment_ref: intent(x), target: x.metadata?.invoice_payment_id ?? null, amount_cents: x.amount, refunded_cents: x.amount_refunded ?? 0, created_at: at(x) })),
      ...transfers.map((x) => ({ type: "transfer" as const, id: x.id, target: x.metadata?.payout_id ?? null, amount_cents: x.amount, reversed_cents: x.amount_reversed ?? 0, created_at: at(x) }))];
  }
}
type Listed = { id: string; amount: number; created: number; status?: string; amount_refunded?: number; amount_reversed?: number; reversed?: boolean; payment_intent?: string | { id: string } | null; metadata?: Record<string, string> };
export type ProviderItem = { type: "charge" | "transfer"; id: string; payment_ref?: string | null; target: string | null; amount_cents: number; refunded_cents?: number; reversed_cents?: number; created_at: string };

/** `t=…,v1=…[,v1=…]`; more than one secret (comma separated) while one is being replaced, or for the second Connect endpoint. */
export function verifyStripeSignature(body: string, header: string | null, secrets: string | undefined, now = Date.now()): WebhookCheck {
  const keys = (secrets ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!keys.length) return { ok: false, reason: "missing_secret" };
  const parts = (header ?? "").split(",").map((x) => x.trim().split("=", 2));
  const t = Number(parts.find(([k]) => k === "t")?.[1]), sigs = parts.filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "")).map(([, v]) => Buffer.from(v!, "hex"));
  if (!Number.isInteger(t) || !sigs.length) return { ok: false, reason: "malformed" };
  const ok = keys.some((k) => { const want = createHmac("sha256", k).update(`${t}.${body}`).digest(); return sigs.some((s) => timingSafeEqual(s, want)); });
  return !ok ? { ok: false, reason: "bad_signature" } : Math.abs(now / 1000 - t) > 300 ? { ok: false, reason: "stale" } : { ok: true };
}

export type TestEvent = { provider: "stripe_test" | "checkr_test"; id: string; type: string; kind: string; target?: string; ref?: string; payment_ref?: string; amount_cents?: number; currency?: string; ready?: boolean; result?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Obj = { id?: string; metadata?: Record<string, string>; payment_status?: string; amount_total?: number; amount_refunded?: number; amount?: number; currency?: string; payment_intent?: string | { id: string } | null; capabilities?: { transfers?: string } };

/** What one Stripe event means here; null = nothing to do with us. */
export function readStripeEvent(e: { id: string; type: string; data: { object: Obj } }): TestEvent | null {
  const o = e.data.object, base = { provider: "stripe_test" as const, id: e.id, type: e.type, ref: o.id, currency: o.currency };
  const payment_ref = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
  const invoice = o.metadata?.invoice_payment_id, payout = o.metadata?.payout_id, mine = (id?: string) => (id && UUID.test(id) ? id : null);
  if (e.type === "charge.dispute.created") return payment_ref ? { ...base, kind: "invoice_disputed", payment_ref, amount_cents: o.amount } : null;
  if (e.type === "account.updated") return { ...base, kind: "payout_account", ready: o.capabilities?.transfers === "active" };
  if (mine(invoice)) {
    const x = { ...base, target: invoice, payment_ref };
    if (e.type === "checkout.session.completed" && o.payment_status === "paid") return { ...x, kind: "invoice_paid", amount_cents: o.amount_total };
    if (e.type === "checkout.session.expired") return { ...x, kind: "invoice_expired" };
    if (e.type === "charge.refunded") return { ...x, kind: "invoice_refunded", amount_cents: o.amount_refunded };
  }
  if (mine(payout)) {
    if (e.type === "transfer.created") return { ...base, target: payout, kind: "payout_paid", amount_cents: o.amount };
    if (e.type === "transfer.reversed") return { ...base, target: payout, kind: "payout_reversed", amount_cents: o.amount };
  }
  return null;
}
