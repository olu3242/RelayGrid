import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { composeMessage, type ClaimedMessage } from "@/domains/messages/outbound";
import { CheckrTest, checkrTestFromEnv, readCheckrEvent, verifyCheckrSignature } from "@/server/adapters/checkr-test";
import { messagingMissing, messengerFromEnv, ResendEmail, TwilioSms } from "@/server/adapters/messaging";
import { ProviderError, providerUrl } from "@/server/adapters/provider-http";
import { readStripeEvent, StripeTest, stripeTestFromEnv, verifyStripeSignature } from "@/server/adapters/stripe-test";
import { SWITCHES, switchMissing, type SwitchKey } from "@/server/connection-settings";
import { providerReadiness } from "@/server/services/provider-readiness";
import { verifyUptimeKey } from "@/server/uptime-key";

const reply = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
const broken = (code: string) => vi.fn<typeof fetch>(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); });
const sent = (f: ReturnType<typeof reply>) => { const [url, init] = f.mock.calls[0]!; return { url: String(url), headers: init!.headers as Record<string, string>, body: init!.body as string | URLSearchParams }; };
const failure = async (p: Promise<unknown>) => p.then(() => { throw new Error("it did not fail"); }, (e: ProviderError) => e);
const mail = { id: "m-1", to: "rosa@example.test", subject: "S", text: "T" };

describe("B107 messages", () => {
  const email = (f: typeof fetch) => new ResendEmail({ key: "k", from: "RelayGrid <x@example.test>", url: "https://mail.test", fetcher: f });
  const sms = (f: typeof fetch, from = "+12105550100") => new TwilioSms({ account: "AC1", token: "t", from, url: "https://sms.test", fetcher: f });

  it("sends an email once: the message id is the key a repeat is recognised by", async () => {
    const f = reply(200, { id: "re_1" });
    expect(await email(f).send(mail)).toBe("re_1");
    expect(sent(f)).toMatchObject({ url: "https://mail.test/emails", headers: { "idempotency-key": "m-1", authorization: "Bearer k" } });
    expect(JSON.parse(sent(f).body as string)).toMatchObject({ to: ["rosa@example.test"], subject: "S", text: "T" });
    expect(await email(reply(409, { name: "invalid_idempotent_request" })).send(mail)).toBeNull();           // the first one arrived
    expect(await failure(email(reply(409, { name: "concurrent_idempotent_requests" })).send(mail))).toMatchObject({ retry: true });
  });
  it("tells a passing failure from a final one, and keeps no address from the provider's answer", async () => {
    expect(await failure(email(reply(429, {})).send(mail))).toMatchObject({ retry: true });
    expect(await failure(email(broken("ECONNREFUSED")).send(mail))).toMatchObject({ retry: true, reached: false });
    const e = await failure(email(reply(422, { name: "validation_error", message: "rosa@example.test is not valid" })).send(mail));
    expect(e).toMatchObject({ retry: false }); expect(e.message).toContain("validation_error"); expect(e.message).not.toContain("rosa");
  });
  it("never repeats a text that may have been sent", async () => {
    const f = reply(201, { sid: "SM1" });
    expect(await sms(f).send({ ...mail, to: "+12105550142" })).toBe("SM1");
    expect(String(sent(f).body)).toBe("To=%2B12105550142&Body=T&From=%2B12105550100");
    const g = reply(201, { sid: "SM2" }); await sms(g, "MG9").send(mail); expect(String(sent(g).body)).toContain("MessagingServiceSid=MG9");
    expect(await failure(sms(reply(503, {})).send(mail))).toMatchObject({ retry: false, reached: true });
    expect(await failure(sms(broken("UND_ERR_SOCKET")).send(mail))).toMatchObject({ retry: false });
    expect(await failure(sms(broken("ECONNREFUSED")).send(mail))).toMatchObject({ retry: true });
    expect(await failure(sms(reply(429, { code: 20429 })).send(mail))).toMatchObject({ retry: true });
  });
  it("writes plain words with a link, and no private detail", () => {
    const m: ClaimedMessage = { id: "1", kind: "recipient_update", channel: "email", template: "picked_up", to: "rosa@example.test", token: "abc", merchant: "Alamo Florist", reference: "1a2b3c4d", window_end: "2027-01-04T20:00:00Z", alert: null };
    const c = composeMessage(m, "https://app.test");
    expect(c.subject).toBe("Your delivery is on its way (Alamo Florist)");
    expect(c.text).toContain("https://app.test/track/abc"); expect(c.text).toContain("Mon 2:00"); expect(c.text).toContain("stop these messages");
    expect(composeMessage({ ...m, token: null }, "https://app.test").text).not.toContain("/track/");
    const text = composeMessage({ ...m, channel: "sms" }, "https://app.test").text;
    expect(text).toMatch(/Reply STOP to end\.$/); expect(text.length).toBeLessThan(320);
    expect(composeMessage({ ...m, kind: "alert", template: "alert_reminder", alert: "the worker stopped" }, "https://app.test")).toMatchObject({ subject: "Ziplogistics alert: Still open: the worker stopped" });
  });
  it("is off unless named, and says what is missing by name", () => {
    expect(messengerFromEnv({})).toEqual({});
    expect(messagingMissing({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "x" }, "email")).toEqual(["RESEND_API_KEY", "AUTH_SITE_URL"]);
    expect(() => messengerFromEnv({ SMS_PROVIDER: "twilio" })).toThrow(/TWILIO_ACCOUNT_SID/);
    expect(() => messagingMissing({ EMAIL_PROVIDER: "other" }, "email")).toThrow(/off or resend/);
  });
});

it("a provider address can be changed for local tests only, so keys go nowhere else", () => {
  const env = { APP_ENV: "ci", STRIPE_API_URL: "http://127.0.0.1:9/" };
  expect(providerUrl(env, "STRIPE_API_URL", "https://api.stripe.com")).toBe("http://127.0.0.1:9");
  expect(() => providerUrl({ ...env, APP_ENV: "staging" }, "STRIPE_API_URL", "x")).toThrow(/local tests only/);
  expect(() => providerUrl({ ...env, STRIPE_API_URL: "https://evil.test" }, "STRIPE_API_URL", "x")).toThrow(/local tests only/);
});

describe("B111 card payments in test mode", () => {
  it("refuses a live key and a live answer", async () => {
    expect(() => stripeTestFromEnv({ STRIPE_TEST_SECRET_KEY: "sk_live_x" })).toThrow(/test-mode key/);
    expect(stripeTestFromEnv({})).toBeNull();
    await expect(new StripeTest("sk_test_x", "https://pay.test", reply(200, { id: "cs", url: "u", livemode: true })).accountLink("a", "r")).rejects.toThrow(/live mode/);
  });
  it("asks for exactly the amount, once per payment, and sends no name", async () => {
    const f = reply(200, { id: "cs_1", url: "https://pay.test/c", livemode: false });
    const p = { id: "p1", amountCents: 2500, invoiceNumber: "INV-1", startedAt: new Date(1_800_000_000_000), returnUrl: "https://app.test/app/merchant" };
    expect(await new StripeTest("sk_test_x", "https://pay.test", f).checkout(p)).toEqual({ ref: "cs_1", url: "https://pay.test/c" });
    const b = sent(f).body as URLSearchParams;
    expect(sent(f).headers["idempotency-key"]).toBe("invoice_payment:p1");
    expect([b.get("line_items[0][price_data][unit_amount]"), b.get("metadata[invoice_payment_id]"), b.get("expires_at")]).toEqual(["2500", "p1", "1800003600"]);
  });
  const now = 1_800_000_000_000, sign = (body: string, key: string, t = now / 1000) => `t=${t},v1=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`;
  it("believes only a fresh signature from one of our secrets", () => {
    expect(verifyStripeSignature("{}", sign("{}", "a"), "b, a", now)).toEqual({ ok: true });
    expect(verifyStripeSignature("{ }", sign("{}", "a"), "a", now)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyStripeSignature("{}", sign("{}", "a", now / 1000 - 301), "a", now)).toEqual({ ok: false, reason: "stale" });
    for (const h of [null, "", "t=1", "v1=zz", "garbage"]) expect(verifyStripeSignature("{}", h, "a", now)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyStripeSignature("{}", sign("{}", ""), "", now)).toEqual({ ok: false, reason: "missing_secret" });
  });
  const id = "11111111-1111-4111-8111-111111111111", ev = (type: string, object: object) => readStripeEvent({ id: "evt_1", type, data: { object } });
  it("reads only events about our own payments", () => {
    const meta = { metadata: { invoice_payment_id: id } };
    expect(ev("checkout.session.completed", { id: "cs_1", ...meta, payment_status: "paid", amount_total: 2500, currency: "usd", payment_intent: "pi_1" })).toMatchObject({ kind: "invoice_paid", target: id, ref: "cs_1", amount_cents: 2500, payment_ref: "pi_1" });
    expect(ev("checkout.session.completed", { id: "cs_1", ...meta, payment_status: "unpaid" })).toBeNull();
    expect(ev("charge.refunded", { id: "ch_1", ...meta, amount_refunded: 500, currency: "usd" })).toMatchObject({ kind: "invoice_refunded", amount_cents: 500 });
    expect(ev("charge.dispute.created", { id: "dp_1", amount: 2500, payment_intent: { id: "pi_1" } })).toMatchObject({ kind: "invoice_disputed", payment_ref: "pi_1" });
    expect(ev("account.updated", { id: "acct_1", capabilities: { transfers: "pending" } })).toMatchObject({ kind: "payout_account", ready: false });
    expect(ev("transfer.created", { id: "tr_1", metadata: { payout_id: id }, amount: 900 })).toMatchObject({ kind: "payout_paid", target: id });
    for (const x of [ev("checkout.session.completed", { payment_status: "paid", metadata: { invoice_payment_id: "someone-else" } }), ev("transfer.created", { id: "tr_2" }), ev("invoice.paid", meta)]) expect(x).toBeNull();
  });
});

describe("B112 screening in the provider's test environment", () => {
  it("sends a made-up applicant, never the courier", async () => {
    const f = reply(201, { id: "cand_1" });
    expect(await new CheckrTest("key", "pkg", "https://check.test", f).candidate("12345678-aaaa")).toBe("cand_1");
    expect(JSON.parse(sent(f).body as string)).toEqual({ email: "applicant-12345678@example.com", custom_id: "12345678-aaaa", work_locations: [{ country: "US", state: "TX", city: "San Antonio" }] });
    expect(checkrTestFromEnv({})).toBeNull(); expect(() => checkrTestFromEnv({ CHECKR_TEST_API_KEY: "k" })).toThrow(/PACKAGE/);
  });
  it("believes only its signature and reads only finished reports", () => {
    const sig = createHmac("sha256", "key").update("{}").digest("hex");
    expect(verifyCheckrSignature("{}", sig, "key")).toEqual({ ok: true }); expect(verifyCheckrSignature("{} ", sig, "key")).toMatchObject({ ok: false });
    expect(verifyCheckrSignature("{}", null, "key")).toMatchObject({ reason: "malformed" }); expect(verifyCheckrSignature("{}", sig, undefined)).toMatchObject({ reason: "missing_secret" });
    expect(readCheckrEvent({ id: "e1", type: "report.completed", data: { object: { candidate_id: "cand_1", result: "clear" } } })).toMatchObject({ kind: "screening", ref: "cand_1", result: "clear" });
    expect(readCheckrEvent({ id: "e2", type: "report.created", data: { object: { candidate_id: "cand_1", result: null } } })).toBeNull();
  });
});

describe("settings", () => {
  const full = { INFERENCE_PROVIDER: "anthropic", INFERENCE_MODEL: "test-model", INFERENCE_INPUT_USD_PER_MTOK: "1", INFERENCE_OUTPUT_USD_PER_MTOK: "5", ANTHROPIC_API_KEY: "secret-value", WEBHOOK_SIGNING_KEY: "secret-value-of-32-characters-xx", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "secret-value", EMAIL_FROM: "secret-value", AUTH_SITE_URL: "https://app.test", STRIPE_TEST_SECRET_KEY: "secret-value", STRIPE_TEST_WEBHOOK_SECRET: "secret-value", CHECKR_TEST_API_KEY: "secret-value", CHECKR_TEST_PACKAGE: "secret-value" };
  it("a switch says what is missing, by name only", () => {
    for (const k of Object.keys(SWITCHES) as SwitchKey[]) expect(switchMissing(k, full), k).toEqual([]);
    expect(switchMissing("payouts_test", { ...full, STRIPE_TEST_WEBHOOK_SECRET: undefined })).toEqual(["STRIPE_TEST_WEBHOOK_SECRET"]);
    expect(switchMissing("customer_updates", {})).toEqual(["EMAIL_PROVIDER or SMS_PROVIDER"]);
  });
  it("B113: a connected provider is shown as unverified, never as working, and no value is printed", () => {
    const rows = providerReadiness(full), at = (a: string) => rows.find((r) => r.adapter === a)!;
    for (const a of ["payments", "payouts", "screening", "email"]) expect(at(a).status, a).toBe("CONFIGURED_UNVERIFIED");
    expect(at("sms").status).toBe("CAPTURE_ONLY");
    expect(rows.filter((r) => r.adapter === "payments")).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("secret-value");
  });
  it("B108: the uptime address answers only its own key", () => {
    const key = "u".repeat(32);
    expect(verifyUptimeKey(`Bearer ${key}`, key)).toBe(true);
    for (const h of [null, "", key, `Bearer ${key}x`]) expect(verifyUptimeKey(h, key)).toBe(false);
    expect(verifyUptimeKey("Bearer short", "short")).toBe(false); expect(verifyUptimeKey("Bearer ", "")).toBe(false);
  });
});
