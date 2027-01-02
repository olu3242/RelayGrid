import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import pg from "pg";
import type { SessionClaims } from "@/server/session";
import type { Q } from "@/server/db";

/**
 * B106-B112: the connections, end to end through the real adapters over HTTP, the real webhook routes and the real worker. The
 * other company is a server on this machine that answers as its documentation says; nothing here shows that the real one agrees.
 */
let me = "";
vi.mock("@/server/auth", async (orig) => ({ ...(await orig<object>()), asUser: <T>(fn: (q: Q, s: SessionClaims) => Promise<T>) => as(me)((q) => fn(q, { sub: me, aal: "aal2" } as SessionClaims)) }));
import { closePool } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { startInvoicePayment, startPayoutSetup, startTestScreening } from "@/server/services/connections";
import { POST as stripeHook } from "@/app/api/webhooks/stripe/route";
import { POST as checkrHook } from "@/app/api/webhooks/checkr/route";
import { GET as uptime } from "@/app/api/uptime/route";
import { as, bookReady, deliverOne, ORG, U, uniq } from "./_flows";

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
const flip = (k: string, on: boolean) => as(U.hq)((q) => q("select public.set_switch($1, $2, 'integration test')", [k, on]));
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50, "k"); if (b.done + b.failed === 0) return; } };

type Call = { path: string; headers: IncomingHttpHeaders; body: string };
let calls: Call[] = [], answer: (c: Call) => [number, object];
const server = createServer((req, res) => { let body = ""; req.on("data", (x) => (body += x)); req.on("end", () => { const c = { path: req.url!, headers: req.headers, body }; calls.push(c); const [s, b] = answer(c); res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); }); });
const ENV: Record<string, string> = { AUTH_SITE_URL: "https://app.test", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x", EMAIL_FROM: "RelayGrid <updates@example.test>", SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok",
  SMS_FROM: "+12105550100", STRIPE_TEST_SECRET_KEY: "sk_test_x", STRIPE_TEST_WEBHOOK_SECRET: "whsec_x", CHECKR_TEST_API_KEY: "ck_x", CHECKR_TEST_PACKAGE: "test_pro", UPTIME_SECRET: "u".repeat(40) };
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [k, v] of Object.entries({ ...ENV, RESEND_API_URL: url, TWILIO_API_URL: url, STRIPE_API_URL: url, CHECKR_API_URL: url })) vi.stubEnv(k, v);
});
let n = 0;
beforeEach(() => { calls = []; answer = (c) => [200, c.path.startsWith("/2010") ? { sid: `SM${++n}` } : { id: `${c.path.split("/").at(-1)}_${++n}`, url: `https://provider.test${c.path}`, invitation_url: "https://provider.test/apply", livemode: false }]; });
afterAll(async () => { vi.unstubAllEnvs(); server.close(); await admin.end(); await closePool(); });

const stripe = async (type: string, object: object, o: { id?: string; live?: boolean; key?: string } = {}) => {
  const raw = JSON.stringify({ id: o.id ?? uniq("evt"), type, livemode: o.live ?? false, data: { object } }), t = Math.floor(Date.now() / 1000);
  const r = await stripeHook(new NextRequest("http://local/api/webhooks/stripe", { method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${createHmac("sha256", o.key ?? "whsec_x").update(`${t}.${raw}`).digest("hex")}` } }));
  return { http: r.status, ...(await r.json() as { status?: string; error?: string }) };
};

describe("B107 updates to a recipient", () => {
  const messages = (order: string) => sql<{ template: string; channel: string; status: string; attempts: number; error: string | null }>("select template, channel, status, attempts, error from public.outbound_messages where order_id = $1 order by created_at", [order]);
  it("says nothing while off, then tells the story once, with a link that works, through a provider that fails once", async () => {
    const quiet = await bookReady(ORG.alamo, U.alamo, uniq("K"));
    await drain(); await tick("worker.k"); expect(await messages(quiet)).toEqual([]); expect(calls).toEqual([]);

    await flip("customer_updates", true);
    const create = async () => (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG.alamo, JSON.stringify({ pickup_address: "1 A St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.41, pickup_lng: -98.49,
      dropoff_address: "2 B St, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.465, dropoff_lng: -98.46, recipient_name: "Rosa", recipient_phone: "210-555-0142", package_count: 1, weight_grams: 900 }), uniq("idem-k")])))[0]!.id;
    const id = await create();
    await as(U.alamo)((q) => q("select public.set_recipient_contact($1, 'rosa@example.test', false, true)", [id]));
    const { quoteDraftOrder } = await import("@/server/services/operations"); const { withService } = await import("@/server/db");
    await withService(U.ops, (q) => quoteDraftOrder(q, id));
    await as(U.alamo)((q) => q("select public.transition_order($1, 'confirmed')", [id]));
    await drain();

    answer = () => [503, {}]; await tick("worker.k");
    expect(await messages(id)).toMatchObject([{ template: "confirmed", channel: "email", status: "queued", attempts: 1 }]);
    await sql("update public.outbound_messages set next_attempt_at = now() where order_id = $1", [id]);
    answer = () => [200, { id: "re_1" }]; await tick("worker.k"); await tick("worker.k");
    expect(await messages(id)).toMatchObject([{ status: "sent", attempts: 2 }]);
    const mails = calls.filter((c) => c.path === "/emails");
    expect(mails).toHaveLength(2); expect(mails[0]!.headers["idempotency-key"]).toBe(mails[1]!.headers["idempotency-key"]);   // the provider can tell it is the same one
    const m = JSON.parse(mails[1]!.body) as { to: string[]; text: string };
    expect(m.to).toEqual(["rosa@example.test"]); expect(m.text).toContain("Alamo Florist");
    const token = /https:\/\/app\.test\/track\/([0-9a-f]{48})/.exec(m.text)![1]!;
    const { withAnon } = await import("@/server/db");
    expect((await withAnon((q) => q<{ t: { updates_on: boolean } }>("select public.get_tracking($1) t", [token])))[0]!.t.updates_on).toBe(true);
    await withAnon((q) => q("select public.stop_recipient_updates($1)", [token]));
    await as(U.alamo)((q) => q("select public.transition_order($1, 'ready_for_pickup')", [id])); await drain(); calls = []; await tick("worker.k");
    expect(calls.filter((c) => c.path === "/emails")).toEqual([]);
    await flip("customer_updates", false);
  }, 60_000);

  it("a provider that is not set up fails in words instead of staying quiet", async () => {
    await flip("alert_messages", true); await as(U.hq)((q) => q("select public.set_alert_contact('on-call@example.test', null)"));
    vi.stubEnv("RESEND_API_KEY", ""); await as(U.hq)((q) => q("select public.queue_test_message()")); await tick("worker.k");
    expect(await sql("select status, error from public.outbound_messages where kind = 'test'")).toEqual([{ status: "failed", error: "email is not fully set up: missing RESEND_API_KEY" }]);
    vi.stubEnv("RESEND_API_KEY", "re_x");
  });
});

describe("B108 alerts outside the app", () => {
  const ask = (key: string | null) => uptime(new NextRequest("http://local/api/uptime", key ? { headers: { authorization: `Bearer ${key}` } } : {}));
  it("a stopped worker is reported by the outside check, once", async () => {
    await tick("worker.k", { evaluate: true });
    expect((await ask(null)).status).toBe(404); expect((await ask("wrong".repeat(9))).status).toBe(404); expect(calls.filter((c) => c.body.includes("alert"))).toEqual([]);
    await sql("update app_private.worker_heartbeats set last_beat_at = now() - interval '2 hours'"); calls = [];
    const r = await ask(ENV.UPTIME_SECRET!);
    expect(r.status).toBe(503); expect((await r.json() as { failing: string[] }).failing.join()).toContain("worker");
    await ask(ENV.UPTIME_SECRET!);
    const alerts = calls.filter((c) => c.path === "/emails").map((c) => JSON.parse(c.body) as { to: string[]; subject: string });
    expect(alerts.length).toBeGreaterThan(0); expect(new Set(alerts.map((a) => a.subject)).size).toBe(alerts.length);
    expect(alerts.every((a) => a.to[0] === "on-call@example.test" && a.subject.startsWith("Ziplogistics alert:"))).toBe(true);
    await flip("alert_messages", false);
    await tick("worker.k", { evaluate: true });
    await sql("update public.ops_alerts set status = 'resolved', resolved_at = now() where status <> 'resolved'");
  }, 30_000);
});

describe("B111 a merchant pays an invoice by card (test mode)", () => {
  it("charges what is owed once, survives a lost answer, and believes only signed test events", async () => {
    await flip("card_payments_test", true);
    const { id: order } = await deliverOne(); await as(U.fin)((q) => q("select public.settle_order($1)", [order]));
    const inv = (await as(U.fin)((q) => q<{ id: string }>("select public.issue_merchant_invoice($1, current_date - 2, current_date + 1, 15)::text id", [ORG.alamo])))[0]!.id;
    me = U.pearl; await expect(startInvoicePayment(inv)).rejects.toThrow("invoice not found");
    me = U.alamoOwner;
    answer = () => [500, {}]; await expect(startInvoicePayment(inv)).rejects.toThrow("the payment provider refused the request (500)");
    answer = () => [200, { id: "cs_1", url: "https://provider.test/pay", livemode: false }];
    expect(await startInvoicePayment(inv)).toBe("https://provider.test/pay");
    expect(new Set(calls.map((c) => c.headers["idempotency-key"])).size).toBe(1); expect(calls[0]!.body).toBe(calls[1]!.body);
    const [p] = await sql<{ id: string; amount_cents: number }>("select id::text, amount_cents from public.invoice_payments where invoice_id = $1", [inv]);
    const paid = { id: "cs_1", metadata: { invoice_payment_id: p!.id }, payment_status: "paid", amount_total: p!.amount_cents, currency: "usd", payment_intent: "pi_1" };
    expect(await stripe("checkout.session.completed", paid, { key: "wrong" })).toMatchObject({ http: 400, error: "bad_signature" });
    expect(await stripe("checkout.session.completed", paid, { live: true })).toMatchObject({ http: 400, error: "live events are not accepted" });
    expect(await stripe("checkout.session.completed", { ...paid, amount_total: 1 })).toMatchObject({ http: 202, status: "mismatch" });
    expect(await stripe("charge.refunded", { id: "ch_1", metadata: paid.metadata, amount_refunded: 100, currency: "usd" })).toMatchObject({ http: 409 });    // before its payment: sent again later
    const both = await Promise.all([stripe("checkout.session.completed", paid, { id: "evt_same" }), stripe("checkout.session.completed", paid, { id: "evt_same" })]);
    expect(both.every((r) => r.http === 200)).toBe(true);
    expect(await sql("select outstanding_cents::int o, aging_bucket b from public.merchant_receivables where invoice_id = $1", [inv])).toEqual([{ o: 0, b: "paid" }]);
    expect(await sql("select count(*)::int n from public.journal_entries where invoice_id = $1", [inv])).toEqual([{ n: 1 }]);
    await expect(startInvoicePayment(inv)).rejects.toThrow("nothing is left to pay");
    vi.stubEnv("STRIPE_TEST_WEBHOOK_SECRET", ""); expect((await stripe("checkout.session.completed", paid)).http).toBe(503); vi.stubEnv("STRIPE_TEST_WEBHOOK_SECRET", "whsec_x");
  }, 60_000);
});

describe("B112 screening and payouts (test mode)", () => {
  it("a courier is screened and paid through the provider's test mode", async () => {
    await flip("screening_test", true); await flip("payouts_test", true);
    const { id: order, route } = await deliverOne(); me = route.courier;
    await as(U.fin)((q) => q("select public.settle_order($1)", [order]));
    const check = (await as(me)((q) => q<{ id: string }>("select public.request_screening(true, 'screening-consent-v1')::text id")))[0]!.id;
    expect(await startTestScreening(check)).toBe("https://provider.test/apply");
    const sent = calls.map((c) => c.body).join(), [who] = await sql<{ email: string }>("select email from auth.users where id = $1", [me]);
    expect(sent).toContain("applicant-"); expect(sent).not.toContain(who!.email);
    await startTestScreening(check); expect(calls.filter((c) => c.path === "/v1/candidates")).toHaveLength(1);        // continuing does not order a second check
    const [{ ref } = { ref: "" }] = await sql<{ ref: string }>("select provider_ref ref from public.screening_checks where id = $1", [check]);
    const raw = JSON.stringify({ id: "rep_1", type: "report.completed", data: { object: { candidate_id: ref, result: "clear" } } });
    const hook = (sig: string) => checkrHook(new NextRequest("http://local/api/webhooks/checkr", { method: "POST", body: raw, headers: { "x-checkr-signature": sig } }));
    expect((await hook("0".repeat(64))).status).toBe(400);
    expect((await hook(createHmac("sha256", "ck_x").update(raw).digest("hex"))).status).toBe(200);
    expect(await sql("select status from public.screening_checks where id = $1", [check])).toEqual([{ status: "TEST_CLEAR" }]);

    const link = await startPayoutSetup(me); expect(link).toContain("account_links");
    const [acct] = await sql<{ ref: string }>("select account_ref ref from public.courier_payout_accounts where courier_user_id = $1", [me]);
    const po = (await as(U.fin)((q) => q<{ id: string }>("select public.create_payout_instruction($1, $2, null, $3)::text id", [me, route.payCents, uniq("po")])))[0]!.id;
    await as(U.fin)(async (q) => q("select public.approve_payout($1)", [po]));
    const state = () => sql<{ status: string }>("select status from public.payout_instructions where id = $1", [po]).then((r) => r[0]!.status);
    calls = []; await tick("worker.k"); expect(calls.filter((c) => c.path === "/v1/transfers")).toEqual([]);                      // the provider has not accepted the courier yet
    await stripe("account.updated", { id: acct!.ref, capabilities: { transfers: "active" } });
    const ok = answer; answer = () => [500, {}]; await tick("worker.k"); expect(await state()).toBe("APPROVED");                  // a lost answer: asked again with the same key
    answer = ok; await tick("worker.k"); await tick("worker.k"); expect(await state()).toBe("SUBMITTED");
    const asked = calls.filter((c) => c.path === "/v1/transfers"); expect(asked).toHaveLength(2); expect(asked[0]!.headers["idempotency-key"]).toBe(asked[1]!.headers["idempotency-key"]);
    expect(new URLSearchParams(asked[0]!.body).get("amount")).toBe(String(route.payCents));
    const [{ tr } = { tr: "" }] = await sql<{ tr: string }>("select provider_ref tr from public.payout_instructions where id = $1", [po]);
    expect(await stripe("transfer.created", { id: tr, metadata: { payout_id: po }, amount: route.payCents, currency: "usd" })).toMatchObject({ http: 200, status: "applied" });
    expect(await state()).toBe("PAID");
  }, 60_000);
});
