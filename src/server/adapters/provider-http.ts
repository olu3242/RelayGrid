/** Shared by the outside-provider adapters (messages, card payments, screening): where to call, and what a failure means. */
export type Env = Record<string, string | undefined>;
export type FetchLike = typeof fetch;

/** `reached` = the provider may have acted on the request. `retry` = the same request can succeed later. */
export class ProviderError extends Error {
  constructor(message: string, readonly retry: boolean, readonly reached: boolean, readonly code: string | null = null) { super(message); this.name = "ProviderError"; }
}

/** The provider's own address. Tests may point it at this machine; anywhere else an override is refused, so keys cannot be sent elsewhere. */
export function providerUrl(env: Env, key: string, official: string): string {
  const v = env[key];
  if (!v) return official;
  const local = env.APP_ENV === "local" || env.APP_ENV === "ci";
  if (!local || !["127.0.0.1", "localhost"].includes(new URL(v).hostname)) throw new Error(`${key} is for local tests only`);
  return v.replace(/\/+$/, "");
}

const NOT_REACHED = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/;
export async function callProvider(name: string, url: string, init: RequestInit, fetcher: FetchLike = fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try { res = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }); }
  catch (e) { throw new ProviderError(`${name} did not answer`, true, !NOT_REACHED.test(`${(e as { cause?: { code?: string } }).cause?.code ?? ""} ${(e as Error).message}`)); }
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (res.ok) return body;
  // only the provider's short code is kept: its message can repeat an address or a number
  const err = (typeof body.error === "object" && body.error ? body.error : body) as Record<string, unknown>;
  const code = [err.code, err.name, err.type].find((x) => typeof x === "string" || typeof x === "number");
  throw new ProviderError(`${name} refused the request (${res.status}${code === undefined ? "" : `, ${String(code).slice(0, 60)}`})`,
    res.status === 408 || res.status === 429 || res.status >= 500, res.status >= 500, code === undefined ? null : String(code));
}
export const form = (o: Record<string, string | number | boolean>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]));
export const basic = (user: string, password = "") => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
