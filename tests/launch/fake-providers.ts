/** Test-only stand-ins on one port: Supabase Auth (the endpoints the adapter calls, with email confirmation on) and Nominatim. */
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

async function handle(method: string, url: URL, body: Record<string, string>, auth: string): Promise<[number, unknown]> {
  if (url.pathname === "/outbox") return [200, outbox];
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
  if (path === "/factors") {
    if (me().factors.some((f) => f.friendly_name === body.friendly_name)) return [422, { error_code: "mfa_factor_name_conflict" }];
    const f = { id: randomUUID(), friendly_name: body.friendly_name!, factor_type: "totp" as const, status: "unverified" as const };
    me().factors.push(f);
    return [200, { id: f.id, type: "totp", totp: { qr_code: "data:image/svg+xml;utf-8,<svg xmlns='http://www.w3.org/2000/svg'/>", secret: "TESTONLY", uri: "otpauth://test" } }];
  }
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
    handle(req.method!, new URL(req.url!, "http://x"), raw ? JSON.parse(raw) as Record<string, string> : {}, String(req.headers.authorization ?? ""))
      .then(([s, b]) => { res.writeHead(s, { "content-type": "application/json" }); res.end(b === null ? undefined : JSON.stringify(b)); }, (e: Error) => { console.error(e); res.writeHead(500); res.end("{}"); });
  });
}).listen(Number(FAKE_PORT), "127.0.0.1");
