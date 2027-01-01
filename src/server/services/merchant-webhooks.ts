import { createHmac } from "node:crypto";
import { lookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { withService } from "../db";

/**
 * B122: delivery updates to a merchant's own system. The address is typed by a merchant, so it must never reach anything inside
 * our network: https on port 443 only, no redirects, and the address is checked at the moment of connecting, not before.
 */
const INSIDE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) INSIDE.addSubnet(net, bits, "ipv4");
// of IPv6 only 2000::/3 is public; inside it, tunnels to IPv4 (6to4, Teredo) and documentation addresses are refused too
const PUBLIC6 = new BlockList(); PUBLIC6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2002::", 16], ["2001::", 23], ["2001:db8::", 32], ["3fff::", 20]] as const) INSIDE.addSubnet(net, bits, "ipv6");
export function isPublicAddress(ip: string): boolean {
  return isIP(ip) === 4 ? !INSIDE.check(ip, "ipv4") : isIP(ip) === 6 ? PUBLIC6.check(ip, "ipv6") && !INSIDE.check(ip, "ipv6") : false;
}

const local = () => ["local", "ci"].includes(process.env.APP_ENV ?? "");
const loopback = (u: URL) => local() && u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname);
/** What a merchant may enter. The address behind the name is checked again on every send. */
export function webhookUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("Enter a full address that starts with https://"); }
  if (loopback(u)) return u.href;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash) throw new Error("Enter an address that starts with https://, without a password or a port.");
  if (isIP(host) ? !isPublicAddress(host) : !/\.[a-z][a-z0-9-]*$/i.test(host)) throw new Error("That address cannot be reached from the internet.");
  return u.href;
}
const publicLookup: LookupFunction = (host, opts, done) => lookup(host, { ...opts, all: true }, (err, found) => {
  if (err) return done(err, "", 4);
  const bad = found.find((a) => !isPublicAddress(a.address));
  if (bad || !found.length) return done(new Error("address not allowed"), "", 4);
  if (opts.all) return (done as unknown as (e: null, a: typeof found) => void)(null, found);
  done(null, found[0]!.address, found[0]!.family);
});

/** Made from the server's key, so no copy lies in the database. A new version replaces it; the old one still signs for a day. */
export function webhookSecret(webhook: string, version: number, key = process.env.WEBHOOK_SIGNING_KEY): string {
  if (!key || key.length < 32) throw new Error("WEBHOOK_SIGNING_KEY must be set (32 characters or more)");
  return `whsec_${createHmac("sha256", key).update(`${webhook}:${version}`).digest("hex")}`;
}
export const signWebhook = (body: string, secrets: string[], at = Math.floor(Date.now() / 1000)) =>
  [`t=${at}`, ...secrets.map((s) => `v1=${createHmac("sha256", s).update(`${at}.${body}`).digest("hex")}`)].join(",");

export function post(raw: string, body: string, headers: Record<string, string>, timeoutMs = 10_000): Promise<number> {
  const u = new URL(webhookUrl(raw)), host = u.hostname.replace(/^\[|\]$/g, ""), plain = loopback(u);
  const opts: RequestOptions = { method: "POST", hostname: host, port: u.port || undefined, path: u.pathname + u.search, agent: false, headers: { ...headers, "content-length": Buffer.byteLength(body) },
    signal: AbortSignal.timeout(timeoutMs), ...(plain ? {} : { lookup: publicLookup }) };
  return new Promise((ok, no) => {
    const req = (plain ? httpRequest : httpsRequest)(opts, (res) => { ok(res.statusCode ?? 0); res.destroy(); });   // the answer's text is not read
    req.on("error", no); req.end(body);
  });
}

type Claimed = { id: string; url: string; webhook: string; secret_version: number; secret_changed_at: string; event: string; created_at: string; data: Record<string, unknown> | null };
export async function sendWebhooks(): Promise<{ sent: number; failed: number }> {
  const due = (await withService(null, (q) => q<{ d: Claimed[] }>("select public.claim_webhooks(20) d")))[0]!.d, out = { sent: 0, failed: 0 };
  await Promise.all(due.map(async (d) => {
    let code: number | null = null, error: string | null = null;
    try {
      const body = JSON.stringify({ id: d.id, event: d.event, created_at: d.created_at, data: d.data ?? {} });
      const old = d.secret_version > 1 && Date.now() - Date.parse(d.secret_changed_at) < 86_400_000;
      code = await post(d.url, body, { "content-type": "application/json", "user-agent": "RelayGrid-Webhooks/1", "relaygrid-delivery": d.id,
        "relaygrid-signature": signWebhook(body, [d.secret_version, ...(old ? [d.secret_version - 1] : [])].map((v) => webhookSecret(d.webhook, v))) });
      if (code < 200 || code > 299) error = `it answered ${code}`;
    } catch (e) { error = /not allowed|cannot be reached/.test((e as Error).message) ? "that address cannot be reached from the internet" : /WEBHOOK_SIGNING_KEY/.test((e as Error).message) ? "the signing key is not set" : "it did not answer"; }
    await withService(null, (q) => q("select public.finish_webhook($1, $2, $3, $4)", [d.id, !error, code, error]));
    if (error) out.failed++; else out.sent++;
  }));
  return out;
}
