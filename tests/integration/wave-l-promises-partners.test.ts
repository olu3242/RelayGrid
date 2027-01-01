import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import pg from "pg";
import type { SessionClaims } from "@/server/session";
import type { Q } from "@/server/db";

/**
 * B116-B124 through the real routes, services and worker. The payment provider, the text provider and the merchant's system are
 * one server on this machine; nothing here shows that the real ones agree with their documentation.
 */
let me = "";
vi.mock("@/server/auth", async (orig) => ({ ...(await orig<object>()), asUser: <T>(fn: (q: Q, s: SessionClaims) => Promise<T>) => as(me)((q) => fn(q, { sub: me, aal: "aal2" } as SessionClaims)) }));
import { closePool } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { promiseFits, type Span } from "@/domains/dispatch/promise";
import { applyProviderFinding, compareWithTestProvider } from "@/server/services/connections";
import { webhookSecret } from "@/server/services/merchant-webhooks";
import { GET as list, POST as create } from "@/app/api/v1/orders/route";
import { GET as view, POST as command } from "@/app/api/v1/orders/[id]/route";
import { GET as times } from "@/app/api/v1/times/route";
import { POST as textHook } from "@/app/api/webhooks/twilio/route";
import { as, bookReady, deliverOne, ORG, TERRITORY, U, uniq } from "./_flows";

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
const flip = (k: string, on: boolean) => as(U.hq)((q) => q("select public.set_switch($1, $2, 'integration test')", [k, on]));
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50, "k"); if (b.done + b.failed === 0) return; } };

type Call = { method: string; path: string; headers: IncomingHttpHeaders; body: string };
let calls: Call[] = [], answer: (c: Call) => [number, object];
const server = createServer((req, res) => { let body = ""; req.on("data", (x) => (body += x)); req.on("end", () => { const c = { method: req.method!, path: req.url!, headers: req.headers, body }; calls.push(c); const [s, b] = answer(c); res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); }); });
let base = "", n = 0;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [k, v] of Object.entries({ AUTH_SITE_URL: "https://app.test", SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", SMS_FROM: "+12105550100", TWILIO_API_URL: base,
    STRIPE_TEST_SECRET_KEY: "sk_test_x", STRIPE_TEST_WEBHOOK_SECRET: "whsec_x", STRIPE_API_URL: base, WEBHOOK_SIGNING_KEY: "w".repeat(40) })) vi.stubEnv(k, v);
});
const normal = (c: Call): [number, object] => c.path.startsWith("/v1/charges") || (c.method === "GET" && c.path.startsWith("/v1/transfers")) ? [200, { data: [], has_more: false }] : [200, { id: `${c.path.split("/").at(-1)}_${++n}`, sid: `SM${++n}`, livemode: false }];
beforeEach(() => { calls = []; answer = normal; });
afterAll(async () => { for (const k of ["delivery_promise", "late_control", "merchant_api", "merchant_webhooks", "payouts_test", "customer_updates"]) await sql("update app_private.settings set value = 'false' where key = $1", [`switch:${k}`]).catch(() => {}); vi.unstubAllEnvs(); server.close(); await admin.end(); await closePool(); });

describe("B116 one rule, in the planner and in the database", () => {
  it("both say the same for two hundred random afternoons", async () => {
    await admin.query("begin"); const one = await admin.connect();
    try {
      await one.query("begin"); await one.query("set local session_replication_role = replica");
      await one.query("delete from public.courier_availability"); await one.query("update public.delivery_orders set window_start = null, window_end = null");
      const ids = (await one.query("select id from public.delivery_orders limit 12")).rows.map((r) => r.id as string);
      while (ids.length < 12) ids.push((await one.query("insert into public.delivery_orders (organization_id, requested_by, pickup_address, dropoff_address) values ($1, $2, 'a street 1', 'b street 2') returning id", [ORG.alamo, U.alamo])).rows[0]!.id as string);
      const couriers = (await one.query("select user_id from public.courier_profiles where status = 'active'")).rows.map((r) => r.user_id as string); expect(couriers.length).toBeGreaterThan(0);
      const t0 = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 24 * 3_600_000, at = (h: number) => new Date(t0 + h * 3_600_000);
      let seed = 7; const rnd = (k: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648, Math.floor(seed / 65_536) % k);
      let yes = 0;
      for (let round = 0; round < 200; round++) {
        const shifts: Span[] = couriers.slice(0, 1 + rnd(couriers.length)).map((_, i) => { const s = rnd(5) + i % 2; return { start: at(s), end: at(s + 2 + rnd(6)) }; });
        const booked: Span[] = Array.from({ length: rnd(round % 2 ? 12 : 5) }, () => { const s = rnd(8); return { start: at(s), end: at(s + 1 + rnd(4)) }; }), ws = rnd(8), want = { start: at(ws), end: at(ws + 1 + rnd(4)) };
        await one.query("delete from public.courier_availability");
        for (const [i, s] of shifts.entries()) await one.query("insert into public.courier_availability (courier_user_id, during) values ($1, tstzrange($2, $3))", [couriers[i], s.start, s.end]);
        await one.query("update public.delivery_orders set status = 'draft' where id = any($1)", [ids]);
        for (const [i, b] of booked.entries()) await one.query("update public.delivery_orders set status = 'confirmed', window_start = $2, window_end = $3 where id = $1", [ids[i], b.start, b.end]);
        const db = (await one.query("select app_private.promise_fits($1, $2) ok", [want.start, want.end])).rows[0]!.ok as boolean, ts = promiseFits(booked, shifts, 1.5, want);
        expect({ round, ok: db }).toEqual({ round, ok: ts }); if (ts) yes++;
      }
      expect(yes).toBeGreaterThan(20); expect(yes).toBeLessThan(180);                      // both answers were really compared
    } finally { await one.query("rollback"); one.release(); await admin.query("rollback"); }
  }, 60_000);

  it("two bookings at once cannot both take the last place", async () => {
    await flip("delivery_promise", true);
    const { quoteDraftOrder } = await import("@/server/services/operations"), { withService } = await import("@/server/db");
    const [w] = await sql<{ s: Date; e: Date }>("select ((now() at time zone 'America/Chicago')::date + 9 + time '12:00') at time zone 'America/Chicago' s, ((now() at time zone 'America/Chicago')::date + 9 + time '14:00') at time zone 'America/Chicago' e");
    const [k] = await sql<{ id: string }>("select user_id id from public.courier_profiles where status = 'active' order by 1 limit 1");
    await sql("insert into public.courier_availability (courier_user_id, during) values ($1, tstzrange($2, $3))", [k!.id, w!.s, w!.e]);
    await sql("update public.courier_profiles set eligibility_expires_on = current_date + 300 where user_id = $1", [k!.id]);
    const make = async () => { const id = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG.alamo, JSON.stringify({ pickup_address: "1 A St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.41, pickup_lng: -98.49, dropoff_address: "2 B St, San Antonio, TX",
      dropoff_postal_code: "78209", dropoff_lat: 29.465, dropoff_lng: -98.46, recipient_name: "R", recipient_phone: "210-555-0100", package_count: 1, weight_grams: 900, window_start: w!.s, window_end: w!.e }), uniq("idem-race")])))[0]!.id; await withService(U.ops, (q) => quoteDraftOrder(q, id)); return id; };
    const ids = [await make(), await make(), await make(), await make(), await make()];
    const r = await Promise.allSettled(ids.map((id) => as(U.alamo)((q) => q("select public.transition_order($1, 'confirmed')", [id]))));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3);                     // 1.5 an hour for two hours
    await flip("delivery_promise", false);
  }, 30_000);
});

const api = (method: string, path: string, o: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  new NextRequest(`http://local${path}`, { method, headers: { ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), "x-forwarded-for": "203.0.113.9", ...o.headers }, ...(o.body === undefined ? {} : { body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) }) });
const order = (reference: string, extra: object = {}) => ({ reference, pickup: { address: "1100 S Alamo St, San Antonio, TX", zip: "78210", lat: 29.4106, lng: -98.4936 }, dropoff: { address: "6000 Broadway, San Antonio, TX", zip: "78209", lat: 29.476, lng: -98.4651, name: "Rosa", phone: "210-555-0142" }, weight_grams: 900, ...extra });
type Body = { order: { id: string; status: string; price_cents: number; reference: string; history: { status: string }[] }; orders: { id: string }[]; warnings: { code: string; message: string }[]; free_times?: object[]; times: object[]; error: { code: string; message: string } };
const read = async (r: Response) => ({ http: r.status, ...(await r.json() as Body) });
const one = (id: string) => ({ params: Promise.resolve({ id }) });

describe("B121 + B122 a merchant's own system", () => {
  let key = "", kid = "";
  it("sends an order with a key, once, at a price it accepts, and follows it", async () => {
    expect((await read(await create(api("POST", "/api/v1/orders", { body: order("X") })))).http).toBe(401);
    await flip("merchant_api", true);
    key = (await as(U.alamoOwner)((q) => q<{ k: string }>("select public.create_api_key($1, 'shop') k", [ORG.alamo])))[0]!.k;
    kid = (await as(U.alamoOwner)((q) => q<{ id: string }>("select id::text from public.list_api_keys($1)", [ORG.alamo])))[0]!.id;
    const ref = uniq("WEB");
    const low = await read(await create(api("POST", "/api/v1/orders", { key, body: order(ref, { confirm_up_to_cents: 100, ready: true }) })));
    expect(low).toMatchObject({ http: 201, order: { status: "quoted", reference: ref }, warnings: [{ code: "price_too_high" }] });
    const again = await read(await create(api("POST", "/api/v1/orders", { key, body: order(ref, { confirm_up_to_cents: 5000, ready: true }) })));   // the same reference carries on
    expect(again).toMatchObject({ http: 201, order: { id: low.order.id, status: "ready_for_pickup" }, warnings: [] });
    let twice: string[] = [];
    for (let i = 0; i < 8; i++) {                                                             // sent twice at the same moment: one order, and both answers say so
      const both = await Promise.all([1, 2].map(() => create(api("POST", "/api/v1/orders", { key, body: order(`${ref}-b${i}`, { confirm_up_to_cents: 5000 }), headers: { "idempotency-key": `${ref}-b${i}` } })).then(read)));
      expect(both.map((x) => [x.http, x.order?.status, x.warnings])).toEqual([[201, "confirmed", []], [201, "confirmed", []]]); twice = both.map((x) => x.order.id); expect(new Set(twice).size).toBe(1);
    }
    const seen = await read(await view(api("GET", "/", { key }), one(low.order.id))); expect(seen.order.history.map((h) => h.status)).toContain("confirmed");
    expect(JSON.stringify(seen)).not.toMatch(/courier_pay|contribution|margin/);
    expect((await read(await list(api("GET", `/api/v1/orders?reference=${ref}`, { key })))).orders).toHaveLength(1);
    expect(await sql("select source from public.delivery_orders where id = $1", [low.order.id])).toEqual([{ source: "api" }]);
    expect((await read(await command(api("POST", "/", { key, body: { action: "cancel", reason: "customer changed their mind" } }), one(twice[0]!)))).order.status).toBe("cancelled");
    expect(await sql("select count(*)::int n from app_private.api_keys where key_hash = decode($1, 'hex') and last_used_at is not null", [createHash("sha256").update(key).digest("hex")])).toEqual([{ n: 1 }]);
  }, 30_000);
  it("says what is wrong, and never shows another merchant's order", async () => {
    const bad = await read(await create(api("POST", "/api/v1/orders", { key, body: { ...order("Y"), pay_courier: 1 } }))); expect(bad).toMatchObject({ http: 422, error: { code: "invalid" } }); expect(bad.error.message).toContain("pay_courier");
    expect((await read(await create(api("POST", "/api/v1/orders", { key, body: "{" })))).http).toBe(400);
    expect((await read(await create(api("POST", "/api/v1/orders", { key, body: `"${"x".repeat(21_000)}"` })))).http).toBe(413);
    const other = await bookReady(ORG.pearl, U.pearl, uniq("PEARL"));
    expect((await read(await view(api("GET", "/", { key }), one(other)))).http).toBe(404); expect((await read(await command(api("POST", "/", { key, body: { action: "cancel", reason: "not mine" } }), one(other)))).http).toBe(404);
    expect((await read(await view(api("GET", "/", { key }), one("1' or true --")))).http).toBe(404);
    await as(U.pearl)((q) => q("select public.transition_order($1, 'cancelled', 'test over')", [other]));
    expect((await read(await times(api("GET", "/api/v1/times", { key })))).times).toEqual([]);
  }, 30_000);
  it("a full time is refused with the next free ones, and the order can be moved", async () => {
    await flip("delivery_promise", true);
    const day = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10), ref = uniq("FULL");        // nobody is on shift that day
    const r = await read(await create(api("POST", "/api/v1/orders", { key, body: order(ref, { window: { start: `${day}T18:00:00Z`, end: `${day}T20:00:00Z` }, confirm_up_to_cents: 5000 }) })));
    expect(r).toMatchObject({ http: 201, order: { status: "quoted" } }); expect(r.warnings[0]!.message).toMatch(/free time|no courier time/); expect(r.free_times).toBeDefined();
    const [s] = (await read(await times(api("GET", "/api/v1/times", { key })))).times as { start: string; end: string }[];
    if (s) { expect((await read(await command(api("POST", "/", { key, body: { action: "move", ...s } }), one(r.order.id)))).http).toBe(200); expect((await read(await command(api("POST", "/", { key, body: { action: "confirm", up_to_cents: 5000 } }), one(r.order.id)))).order.status).toBe("confirmed"); }
    await flip("delivery_promise", false);
  }, 30_000);

  it("its system is told of each status, signed, in order, and again after a failure", async () => {
    await flip("merchant_webhooks", true);
    const hook = (await as(U.alamoOwner)((q) => q<{ id: string }>("select public.set_merchant_webhook($1, $2)::text id", [ORG.alamo, `${base}/hook`])))[0]!.id;
    const got = () => calls.filter((c) => c.path === "/hook").map((c) => ({ ...c, json: JSON.parse(c.body) as { id: string; event: string; data: { status?: string; reference?: string } } }));
    await tick("worker.l"); expect(got()).toMatchObject([{ json: { event: "ping" } }]);
    const [t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(got()[0]!.headers["relaygrid-signature"]))!.slice(1);
    expect(createHmac("sha256", webhookSecret(hook, 1)).update(`${t}.${got()[0]!.body}`).digest("hex")).toBe(v1);
    calls = []; const ref = uniq("HOOK"); await create(api("POST", "/api/v1/orders", { key, body: order(ref, { confirm_up_to_cents: 5000, ready: true }) }));
    answer = (c) => c.path === "/hook" ? [500, {}] : normal(c); await tick("worker.l"); await tick("worker.l"); expect(got().map((g) => g.json.data.status)).toEqual(["confirmed"]);
    answer = normal; await sql("update public.webhook_deliveries set next_attempt_at = now() where status = 'queued'"); await tick("worker.l"); await tick("worker.l");
    expect(got().map((g) => g.json.data.status)).toEqual(["confirmed", "confirmed", "ready_for_pickup"]); expect(got()[0]!.json.id).toBe(got()[1]!.json.id);   // the repeat is recognisable
    await as(U.alamoOwner)((q) => q("select public.rotate_webhook_secret($1)", [hook])); calls = [];
    await create(api("POST", "/api/v1/orders", { key, body: order(`${ref}-2`, { confirm_up_to_cents: 5000 }) })); await tick("worker.l");
    const s = String(got()[0]!.headers["relaygrid-signature"]), at = /t=(\d+)/.exec(s)![1];
    for (const v of [1, 2]) expect(s).toContain(createHmac("sha256", webhookSecret(hook, v)).update(`${at}.${got()[0]!.body}`).digest("hex"));                    // both work for a day
    await flip("merchant_webhooks", false);
  }, 60_000);
  it("a key turned off stops at once, and guessing keys is slowed down", async () => {
    await as(U.alamoOwner)((q) => q("select public.revoke_api_key($1)", [kid]));
    expect((await read(await list(api("GET", "/api/v1/orders", { key })))).http).toBe(401);
    let last = 0; for (let i = 0; i < 40 && last !== 429; i++) last = (await list(api("GET", "/api/v1/orders", { key: `rgk_${"0".repeat(48)}`, headers: { "x-forwarded-for": "203.0.113.77" } }))).status; expect(last).toBe(429);
    await flip("merchant_api", false);
  }, 30_000);
});

describe("B118 + B119 money is sent once and compared every day", () => {
  it("after a lost answer the provider is asked first; the comparison finds what it has and we do not", async () => {
    await flip("payouts_test", true);
    const { id, route } = await deliverOne(); me = route.courier; for (const o of route.orders) await as(U.fin)((q) => q("select public.settle_order($1)", [o])); expect(route.orders).toContain(id);
    await sql("insert into public.courier_payout_accounts (courier_user_id, provider, account_ref, ready) values ($1, 'stripe_test', $2, true) on conflict (courier_user_id) do update set ready = true", [me, uniq("acct")]);
    const check = (await as(me)((q) => q<{ id: string }>("select public.request_screening(true, 'screening-consent-v1')::text id")))[0]!.id; await sql("update public.screening_checks set status = 'SIMULATED_CLEAR', expires_on = current_date + 90 where id = $1", [check]);
    const po = (await as(U.fin)((q) => q<{ id: string }>("select public.create_payout_instruction($1, $2, null, $3)::text id", [me, route.payCents, uniq("po-l")])))[0]!.id; await as(U.fin)((q) => q("select public.approve_payout($1)", [po]));
    const asked = () => calls.filter((c) => c.method === "POST" && c.path === "/v1/transfers"), state = async () => (await sql<{ status: string; provider_ref: string | null }>("select status, provider_ref from public.payout_instructions where id = $1", [po]))[0]!;
    answer = (c) => c.method === "POST" && c.path === "/v1/transfers" ? [500, {}] : normal(c); await tick("worker.l"); expect(asked()).toHaveLength(1); expect((await state()).status).toBe("APPROVED");
    answer = (c) => c.method === "GET" && c.path.startsWith("/v1/transfers?transfer_group") ? [200, { data: [{ id: "tr_lost", amount: route.payCents, reversed: false }] }] : normal(c);
    await tick("worker.l"); expect(asked()).toHaveLength(1); expect(await state()).toEqual({ status: "SUBMITTED", provider_ref: "tr_lost" });                 // found, not sent a second time

    const made = Math.floor(Date.now() / 1000) - 3 * 3600;
    answer = (c) => c.path.startsWith("/v1/transfers") ? [200, { data: [{ id: "tr_lost", amount: route.payCents, reversed: false, amount_reversed: 0, created: made, metadata: { payout_id: po } }] }] : normal(c);
    me = U.fin; const r = await compareWithTestProvider(as(U.fin), new Date(Date.now() - 86_400_000), new Date(), "manual");
    expect(r).toMatchObject({ findings: 1 });
    const [f] = await sql<{ id: string }>("select id::text from public.provider_reconciliation_findings where provider_txn_id = 'tr_lost' and resolved_at is null");
    expect(await applyProviderFinding(f!.id)).toContain("Recorded"); expect((await state()).status).toBe("PAID");
    expect(await compareWithTestProvider(as(U.fin), new Date(Date.now() - 86_400_000), new Date(), "manual")).toMatchObject({ findings: 0, matched: 1 });
    await flip("payouts_test", false);
  }, 60_000);
});

describe("B120 STOP by text", () => {
  it("is believed only with the text provider's signature", async () => {
    await flip("customer_updates", true);
    const id = await bookReady(ORG.alamo, U.alamo, uniq("STOP")); await sql("update public.delivery_orders set recipient_phone = '210-555-7788' where id = $1", [id]);
    await sql("insert into public.recipient_contacts (order_id, email, sms, recorded_by) values ($1, 'r@example.test', true, $2)", [id, U.alamo]);
    const url = "https://app.test/api/webhooks/twilio", f = { AccountSid: "AC1", Body: "STOP", From: "+12105557788" };
    const send = (sig: string) => textHook(new NextRequest(url, { method: "POST", headers: { "x-twilio-signature": sig, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f).toString() }));
    const stopped = async () => (await sql<{ on: boolean }>("select exists (select 1 from app_private.contact_suppressions where contact_hash = app_private.contact_hash('+12105557788')) \"on\""))[0]!.on;
    expect((await send("AAAA")).status).toBe(403); expect(await stopped()).toBe(false);
    expect((await send(createHmac("sha1", "tok").update(url + Object.entries(f).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => k + v).join("")).digest("base64"))).status).toBe(200); expect(await stopped()).toBe(true);
    await flip("customer_updates", false);
  }, 30_000);
});

describe("B117 + B124 the worker", () => {
  it("watches for late orders and makes last week's report once", async () => {
    await flip("late_control", true);
    const id = await bookReady(ORG.alamo, U.alamo, uniq("LATE")); await sql("update public.delivery_orders set window_start = now() - interval '2 hours', window_end = now() + interval '5 minutes' where id = $1", [id]);
    await drain(); await sql("delete from public.weekly_reports"); await tick("worker.l", { evaluate: true }); await tick("worker.l", { evaluate: true });
    expect(await sql("select reason from public.late_risks where order_id = $1 and cleared_at is null", [id])).toEqual([{ reason: "no_courier" }]);
    const weeks = (await sql<{ n: number }>("select count(*)::int n from public.weekly_reports"))[0]!.n; expect(weeks).toBe(new Date().getUTCDay() === 1 && new Date().getUTCHours() < 14 ? weeks : 1);
    expect((await sql<{ n: number }>("select count(*)::int n from public.replan_requests where territory_id = $1 and (status in ('pending','processing') or last_reason_at > now() - interval '10 minutes')", [TERRITORY]))[0]!.n).toBeGreaterThan(0);
    await flip("late_control", false);
  }, 60_000);
});
