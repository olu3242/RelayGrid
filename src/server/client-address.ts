import { isIP } from "node:net";

/**
 * B81 (L19) deployment-aware client attribution. Which header can be trusted depends on what sits in front of the app:
 *  - vercel  : Vercel's edge sets x-vercel-forwarded-for / x-real-ip and overwrites any client-supplied x-forwarded-for.
 *  - hops:N  : N trusted reverse proxies each append the peer they saw; the client is the Nth entry from the right.
 *              Anything left of it was written by the client and is ignored (a spoofed header buys nothing).
 *  - none    : no trusted proxy; headers are client-controlled, so per-address limits use one shared bucket and the
 *              account/token scopes carry the protection.
 *  - first   : leftmost x-forwarded-for entry (the pre-B81 behaviour). Local and CI only: it is spoofable.
 * Outside local/CI, TRUSTED_PROXY must be set explicitly (startup fails closed in env()).
 */
export type ProxyTrust = { kind: "vercel" } | { kind: "hops"; hops: number } | { kind: "none" } | { kind: "first" };
export const UNATTRIBUTED = "unknown-client";   // pre-B81 shared-bucket name, kept so existing windows carry over

export function proxyTrust(env: Record<string, string | undefined> = process.env): ProxyTrust {
  const v = (env.TRUSTED_PROXY ?? "").trim().toLowerCase();
  const local = !env.APP_ENV || env.APP_ENV === "local" || env.APP_ENV === "ci";
  if (!v) {
    if (local) return { kind: "first" };
    throw new Error("TRUSTED_PROXY must be set outside local/CI: vercel | hops:N | none");
  }
  if (v === "vercel") return { kind: "vercel" };
  if (v === "none") return { kind: "none" };
  if (v === "first") {
    if (!local) throw new Error("TRUSTED_PROXY=first trusts a client-supplied header and is allowed in local/CI only");
    return { kind: "first" };
  }
  const m = /^hops:([1-9])$/.exec(v);
  if (m) return { kind: "hops", hops: Number(m[1]) };
  throw new Error(`TRUSTED_PROXY ${v} is not one of vercel | hops:N (1-9) | none`);
}

/** Canonical bucket for an address: IPv4 as-is (IPv4-mapped IPv6 unwrapped), IPv6 by /64 (one subscriber allocation). */
export function normalizeAddress(raw: string | null | undefined): string | null {
  let a = (raw ?? "").trim();
  if (!a) return null;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracketed) a = bracketed[1]!;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  a = a.replace(/%.*$/, "").toLowerCase();
  if (a.startsWith("::ffff:") && isIP(a.slice(7)) === 4) a = a.slice(7);
  const kind = isIP(a);
  if (kind === 4) return a;
  if (kind !== 6) return null;
  const [head = "", tail = ""] = a.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = a.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return `${full.slice(0, 4).map((x) => x.padStart(4, "0")).join(":")}::/64`;
}

const xff = (h: Headers) => (h.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);

export function clientAddress(h: Headers, trust: ProxyTrust = proxyTrust()): string {
  let raw: string | undefined;
  if (trust.kind === "vercel") raw = h.get("x-vercel-forwarded-for")?.split(",")[0] ?? h.get("x-real-ip") ?? xff(h)[0];
  else if (trust.kind === "hops") { const list = xff(h); raw = list.length >= trust.hops ? list[list.length - trust.hops] : undefined; }
  else if (trust.kind === "first") raw = xff(h)[0] ?? h.get("x-real-ip") ?? undefined;
  return normalizeAddress(raw) ?? UNATTRIBUTED;
}
