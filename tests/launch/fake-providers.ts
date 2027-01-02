/**
 * Test-only stand-ins on one port: Supabase Auth (the endpoints the adapter calls, with email confirmation on), Nominatim, and for
 * B115 the email, text, card/payout and screening providers. Each of those answers in its documented shape and, where the real one
 * would, posts a signed event to the app. They show that our side works, not that the real provider agrees.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";

const { FAKE_PORT, FAKE_JWT_SECRET = "", FAKE_SITE, DATABASE_URL } = process.env;
const db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
type User = { id: string; email: string; password: string; confirmed: boolean; factors: { id: string; friendly_name: string; factor_type: "totp"; status: "verified" | "unverified" }[] };
const users = new Map<string, User>(), otps = new Map<string, User>(), refresh = new Map<string, { u: User; aal: string }>(), outbox: { to: string; link: string }[] = [];
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const session = (u: User, aal = "aal1") => {
  const h = b64({ alg: "HS256", typ: "JWT" }), p = b64({ sub: u.id, email: u.email, aud: "authenticated", role: "authenticated", aal, exp: Math.floor(Date.now() / 1000) + 3600 });
  const rt = randomUUID(); refresh.set(rt, { u, aal });
  return { access_token: `${h}.${p}.${createHmac("sha256", FAKE_JWT_SECRET).update(`${h}.${p}`).digest("base64url")}`, refresh_token: rt, expires_in: 3600, user: { id: u.id, email: u.email } };
};
const PLACES: Record<string, { lat: string; lon: string; zip: string }> = {
  "1100 S Alamo St": { lat: "29.4106", lon: "-98.4936", zip: "78210" }, "6000 Broadway": { lat: "29.476", lon: "-98.4651", zip: "78209" }, "300 Alamo Plaza": { lat: "29.4252", lon: "-98.4946", zip: "78205" } };


type Page = { back: string; event?: object; object: Record<string, unknown> };
const messages: { channel: string; to: string; text: string }[] = [], pages = new Map<string, Page>(), seen = new Map<string, unknown>(), accounts = new Map<string, string>();
type Money = { id: string; amount: number; created: number; metadata: Record<string, string | undefined>; payment_intent?: unknown; status?: string; transfer_group?: string };
const charges: Money[] = [], transfers: Money[] = [], hooks: { signature: string; raw: string }[] = [], now = () => Math.floor(Date.now() / 1000);   // B119: what the payment provider lists; B122: what a merchant's shop was told
const signed = async (path: "stripe" | "checkr", event: object) => {
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000), mac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");
  const headers: Record<string, string> = path === "stripe" ? { "stripe-signature": `t=${t},v1=${mac(process.env.FAKE_STRIPE_SECRET!, `${t}.${raw}`)}` } : { "x-checkr-signature": mac(process.env.FAKE_CHECKR_KEY!, raw) };
  return (await fetch(`${FAKE_SITE}/api/webhooks/${path}`, { method: "POST", body: raw, headers })).status;
};
const event = (type: string, object: object) => ({ id: `evt_${randomUUID()}`, type, livemode: false, data: { object } });
const again = (event: object) => { void (async () => { for (let i = 0; i < 20 && (await signed("stripe", event)) === 409; i++) await new Promise((r) => setTimeout(r, 300)); })(); };   // as the provider does, only sooner

/** The pages a person sees at the provider: one button that finishes it. */
function page(id: string, pressed: boolean): [number, string] {
  const p = pages.get(id); if (!p) return [404, "gone"];
  return [200, `<!doctype html><html lang="en"><title>Provider test page</title><h1>Provider test page</h1>${pressed ? `<p>Done</p><a href="${p.back}">Back to Ziplogistics</a>` : `<form method="post"><button>Complete</button></form>`}</html>`];
}
function provider(url: URL, b: Record<string, string>, key: string, method: string): unknown {
  if (method === "GET" && url.pathname === "/v1/charges") return { data: charges, has_more: false };
  if (method === "GET" && url.pathname === "/v1/transfers") { const g = url.searchParams.get("transfer_group"); return { data: transfers.filter((t) => !g || t.transfer_group === g), has_more: false }; }
  const host = `http://127.0.0.1:${FAKE_PORT}`, hosted = (id: string, x: Page) => { pages.set(id, x); return `${host}/page/${id}`; };
  if (key && seen.has(key)) return seen.get(key);                                                   // the same key gets the same answer
  const keep = <T>(x: T) => { if (key) seen.set(key, x); return x; };
  if (url.pathname === "/emails") { messages.push({ channel: "email", to: String(b.to), text: `${b.subject}\n${b.text}` }); return keep({ id: `re_${messages.length}` }); }
  if (url.pathname.startsWith("/2010-04-01/")) { messages.push({ channel: "sms", to: b.To!, text: b.Body! }); return { sid: `SM${messages.length}` }; }
  const id = (p: string) => `${p}_${randomBytes(8).toString("hex")}`;
  switch (url.pathname.replace("/v1/", "")) {
    case "checkout/sessions": { const o = { id: id("cs"), metadata: { invoice_payment_id: b["metadata[invoice_payment_id]"] }, payment_status: "paid", amount_total: Number(b["line_items[0][price_data][unit_amount]"]), currency: "usd", payment_intent: id("pi") };
      charges.push({ id: id("ch"), amount: o.amount_total, created: now(), status: "succeeded", payment_intent: o.payment_intent, metadata: o.metadata });
      return keep({ id: o.id, livemode: false, url: hosted(o.id, { back: b.success_url!, event: event("checkout.session.completed", o), object: o }) }); }
    case "accounts": return keep({ id: id("acct"), livemode: false });
    case "account_links": { const o = { id: b.account!, capabilities: { transfers: "active" } }; return { url: hosted(id("link"), { back: b.return_url!, event: event("account.updated", o), object: o }), livemode: false }; }
    case "transfers": { const o = { id: id("tr"), metadata: { payout_id: b["metadata[payout_id]"] }, amount: Number(b.amount), currency: "usd" }; transfers.push({ ...o, created: now(), transfer_group: b.transfer_group }); again(event("transfer.created", o)); return keep({ id: o.id, livemode: false }); }
    case "candidates": { const c = id("cand"); accounts.set(c, b.email!); return keep({ id: c }); }
    case "invitations": { const o = { candidate_id: b.candidate_id, result: "clear" }; return keep({ invitation_url: hosted(id("inv"), { back: `${FAKE_SITE}/app/courier`, event: { id: `rep_${randomUUID()}`, type: "report.completed", data: { object: o } }, object: o }) }); }
  }
  return null;
}

async function handle(method: string, url: URL, body: Record<string, string>, auth: string): Promise<[number, unknown]> {
  if (url.pathname === "/outbox") return [200, outbox];
  if (url.pathname === "/messages") return [200, messages];
  if (url.pathname === "/hooks") return [200, hooks];
  if (url.pathname === "/applicants") return [200, [...accounts.values()]];
  if (url.pathname === "/search") {
    const hit = Object.entries(PLACES).find(([k]) => url.searchParams.get("q")!.startsWith(k))?.[1];
    return [200, hit ? [{ lat: hit.lat, lon: hit.lon, address: { postcode: hit.zip } }] : []];
  }
  const path = url.pathname.replace("/auth/v1", "");
  const me = () => [...users.values()].find((u) => u.id === (JSON.parse(Buffer.from(auth.split(".")[1]!, "base64url").toString()) as { sub: string }).sub)!;
  if (path === "/signup") {
    const email = body.email!.toLowerCase();
    if (users.has(email)) return [200, { id: randomUUID() }];                       // GoTrue hides existing accounts
    const u: User = { id: randomUUID(), email, password: body.password!, confirmed: false, factors: [] }, hash = randomBytes(24).toString("hex");
    await db.query("insert into auth.users (id, email) values ($1, $2)", [u.id, email]);
    users.set(email, u); otps.set(hash, u);
    outbox.push({ to: email, link: `${FAKE_SITE}/auth/confirm?token_hash=${hash}&type=signup` });
    return [200, { id: u.id }];
  }
  if (path === "/recover") {
    const u = users.get(body.email!.toLowerCase()), hash = randomBytes(24).toString("hex");
    if (u) { otps.set(hash, u); outbox.push({ to: u.email, link: `${FAKE_SITE}/auth/confirm?token_hash=${hash}&type=recovery` }); }
    return [200, {}];
  }
  if (path === "/verify") {
    const u = otps.get(body.token_hash!); otps.delete(body.token_hash!);
    if (!u) return [403, { error_code: "otp_expired" }];
    u.confirmed = true; await db.query("update auth.users set email_confirmed_at = now() where id = $1", [u.id]);
    return [200, session(u)];
  }
  if (path === "/token" && url.searchParams.get("grant_type") === "password") {
    const u = users.get(body.email!.toLowerCase());
    if (!u || u.password !== body.password) return [400, { error_code: "invalid_credentials" }];
    return u.confirmed ? [200, session(u)] : [400, { error_code: "email_not_confirmed" }];
  }
  if (path === "/token") { const r = refresh.get(body.refresh_token!); refresh.delete(body.refresh_token!); return r ? [200, session(r.u, r.aal)] : [400, { error_code: "invalid_grant" }]; }
  if (path === "/logout") return [204, null];
  if (path === "/user" && method === "GET") return [200, { id: me().id, email: me().email, factors: me().factors }];
  if (path === "/user" && method === "PUT") { me().password = body.password!; return [200, { id: me().id }]; }
  if (path === "/factors") {
    if (me().factors.some((f) => f.friendly_name === body.friendly_name)) return [422, { error_code: "mfa_factor_name_conflict" }];
    const f = { id: randomUUID(), friendly_name: body.friendly_name!, factor_type: "totp" as const, status: "unverified" as const };
    me().factors.push(f);
    return [200, { id: f.id, type: "totp", totp: { qr_code: `data:image/svg+xml;utf-8,<svg xmlns='http://www.w3.org/2000/svg'>${"<rect x='0' y='0' width='4' height='4'/>".repeat(900)}</svg>`, secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://test" } }];
  }
  const gone = method === "DELETE" && /^\/factors\/([^/]+)$/.exec(path)?.[1];
  if (gone) { me().factors = me().factors.filter((f) => f.id !== gone); return [200, { id: gone }]; }
  const m = /^\/factors\/([^/]+)\/(challenge|verify)$/.exec(path);
  if (m?.[2] === "challenge") return [200, { id: randomUUID(), expires_at: 0 }];
  if (m?.[2] === "verify") {
    const f = me().factors.find((x) => x.id === m[1]);
    if (!f || body.code !== "246810") return [422, { error_code: "mfa_verification_failed" }];
    f.status = "verified"; return [200, session(me(), "aal2")];
  }
  return [404, {}];
}
// the hosted column the local auth stand-in lacks; the bootstrap checks it
await db.query("alter table auth.users add column if not exists email_confirmed_at timestamptz");
createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
    const url = new URL(req.url!, "http://x"), pg = /^\/page\/(\w+)$/.exec(url.pathname)?.[1];
    if (pg) {
      const [s, html] = page(pg, req.method === "POST"), p = pages.get(pg);
      const done = () => { res.writeHead(s, { "content-type": "text/html" }); res.end(html); };
      if (req.method === "POST" && p?.event) { void signed("candidate_id" in p.object ? "checkr" : "stripe", p.event).then(done); return; }
      done(); return;
    }
    if (url.pathname === "/shop") { hooks.push({ signature: String(req.headers["relaygrid-signature"]), raw }); res.writeHead(200); res.end(); return; }
    const form = String(req.headers["content-type"]).includes("form-urlencoded");
    if (/^\/(emails|2010-04-01\/|v1\/)/.test(url.pathname)) {
      const r = provider(url, form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}") as Record<string, string>, String(req.headers["idempotency-key"] ?? ""), req.method!);
      res.writeHead(r ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify(r ?? {})); return;
    }
    handle(req.method!, new URL(req.url!, "http://x"), raw ? JSON.parse(raw) as Record<string, string> : {}, String(req.headers.authorization ?? ""))
      .then(([s, b]) => { res.writeHead(s, { "content-type": "application/json" }); res.end(b === null ? undefined : JSON.stringify(b)); }, (e: Error) => { console.error(e); res.writeHead(500); res.end("{}"); });
  });
}).listen(Number(FAKE_PORT), "127.0.0.1");
