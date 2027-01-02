import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify, type JsonWebKey } from "node:crypto";
import { z } from "zod";

/**
 * B22 hosted identity adapter: Supabase Auth (GoTrue) over its REST API, using only the public anon key.
 * The service-role key is never used here and never reaches browser code. Access tokens are verified server-side
 * (HS256 project secret or the project's JWKS for asymmetric keys) before any claim is trusted.
 *
 * Configuration fails closed: there is no fallback to local synthetic identities (D-0xx, B22 acceptance).
 */
export class AuthConfigError extends Error {}
export class AuthError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message); }
}

export interface SupabaseAuthConfig { url: string; anonKey: string; jwtSecret?: string; jwks?: JsonWebKey[]; siteUrl: string }

export function supabaseAuthConfig(env: Record<string, string | undefined>): SupabaseAuthConfig {
  const missing = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "AUTH_SITE_URL"].filter((k) => !env[k]);
  if (!env.SUPABASE_JWT_SECRET && !env.SUPABASE_JWKS) missing.push("SUPABASE_JWT_SECRET or SUPABASE_JWKS");
  if (missing.length) throw new AuthConfigError(`Hosted authentication is not configured: missing ${missing.join(", ")}. Local sign-in is not used as a fallback.`);
  let url: URL;
  try { url = new URL(env.SUPABASE_URL!); } catch { throw new AuthConfigError("SUPABASE_URL is not a valid URL"); }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new AuthConfigError("SUPABASE_URL must use https");
  if (env.SUPABASE_EXPECTED_REF && !url.hostname.startsWith(`${env.SUPABASE_EXPECTED_REF}.`))
    throw new AuthConfigError(`SUPABASE_URL does not match the expected project reference ${env.SUPABASE_EXPECTED_REF}`);
  if (env.SUPABASE_JWT_SECRET && env.SUPABASE_JWT_SECRET.length < 32) throw new AuthConfigError("SUPABASE_JWT_SECRET is too short");
  let jwks: JsonWebKey[] | undefined;
  if (env.SUPABASE_JWKS) {
    try { jwks = (JSON.parse(env.SUPABASE_JWKS) as { keys: JsonWebKey[] }).keys; } catch { throw new AuthConfigError("SUPABASE_JWKS must be a JWKS JSON document"); }
  }
  return { url: url.origin, anonKey: env.SUPABASE_ANON_KEY!, jwtSecret: env.SUPABASE_JWT_SECRET, jwks, siteUrl: env.AUTH_SITE_URL! };
}

// ---------- access token verification ----------
export const AccessClaims = z.object({
  sub: z.string().uuid().or(z.string().regex(/^[0-9a-f-]{36}$/i)),
  email: z.string().email(),
  aud: z.union([z.string(), z.array(z.string())]),
  role: z.literal("authenticated"),
  exp: z.number().int(),
  aal: z.enum(["aal1", "aal2"]).default("aal1"),
  session_id: z.string().optional(),
});
export type AccessClaims = z.infer<typeof AccessClaims>;

const b64json = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;

export function verifyAccessToken(token: string, cfg: Pick<SupabaseAuthConfig, "jwtSecret" | "jwks">, now = Date.now()): AccessClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("malformed token", "invalid_token", 401);
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  try { header = b64json(h); } catch { throw new AuthError("malformed token", "invalid_token", 401); }
  const signed = Buffer.from(`${h}.${p}`), sig = Buffer.from(s, "base64url");
  let ok = false;
  if (header.alg === "HS256") {
    if (!cfg.jwtSecret) throw new AuthError("HS256 token but no project secret configured", "invalid_token", 401);
    const mac = createHmac("sha256", cfg.jwtSecret).update(signed).digest();
    ok = mac.length === sig.length && timingSafeEqual(mac, sig);
  } else if (header.alg === "ES256" || header.alg === "RS256") {
    const jwk = cfg.jwks?.find((k) => (k as { kid?: string }).kid === header.kid);
    if (!jwk) throw new AuthError("unknown signing key", "invalid_token", 401);
    const key = createPublicKey({ key: jwk, format: "jwk" });
    ok = header.alg === "ES256" ? cryptoVerify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, sig) : cryptoVerify("sha256", signed, key, sig);
  } else throw new AuthError(`unsupported token algorithm ${String(header.alg)}`, "invalid_token", 401);
  if (!ok) throw new AuthError("token signature invalid", "invalid_token", 401);
  const parsed = AccessClaims.safeParse(b64json(p));
  if (!parsed.success) throw new AuthError("token claims invalid", "invalid_token", 401);
  const c = parsed.data;
  if (!(Array.isArray(c.aud) ? c.aud : [c.aud]).includes("authenticated")) throw new AuthError("token audience invalid", "invalid_token", 401);
  if (c.exp * 1000 <= now) throw new AuthError("session expired", "session_expired", 401);
  return c;
}

// ---------- GoTrue REST client ----------
export interface AuthSession { access_token: string; refresh_token: string; expires_at?: number; expires_in: number; user: { id: string; email: string } }
export interface Factor { id: string; factor_type: string; status: "verified" | "unverified"; friendly_name?: string }
type Fetch = typeof fetch;

export class SupabaseAuthClient {
  constructor(private readonly cfg: Pick<SupabaseAuthConfig, "url" | "anonKey" | "siteUrl">, private readonly fetchImpl: Fetch = fetch, private readonly timeoutMs = 8000) {}

  private async call<T>(method: string, path: string, body?: unknown, bearer?: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.url}/auth/v1${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs),
        headers: { apikey: this.cfg.anonKey, "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      });
    } catch (e) {
      throw new AuthError(`identity provider unreachable (${e instanceof Error ? e.name : "error"})`, "provider_unavailable", 503);
    }
    const text = await res.text();
    const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const code = String(data.error_code ?? data.code ?? data.error ?? "auth_error");
      // Never echo provider detail that could enumerate accounts; map to stable, user-safe messages.
      const msg = code === "invalid_credentials" || code === "invalid_grant" ? "Email or password is incorrect."
        : code === "email_not_confirmed" ? "Verify your email address before signing in."
        : code === "user_banned" ? "This account is suspended."
        : code === "mfa_verification_failed" ? "That code was not accepted."
        : code === "otp_expired" ? "This link has expired. Request a new one."
        : code === "weak_password" ? "Choose a stronger password (at least 12 characters)."
        : res.status === 429 ? "Too many attempts. Wait a minute and try again."
        : res.status >= 500 ? "The identity provider is unavailable." : "The request was not accepted.";
      throw new AuthError(msg, code, res.status);
    }
    return data as T;
  }

  signInWithPassword(email: string, password: string) { return this.call<AuthSession>("POST", "/token?grant_type=password", { email, password }); }
  refresh(refreshToken: string) { return this.call<AuthSession>("POST", "/token?grant_type=refresh_token", { refresh_token: refreshToken }); }
  signUp(email: string, password: string) {
    return this.call<{ id?: string }>("POST", `/signup?redirect_to=${encodeURIComponent(`${this.cfg.siteUrl}/auth/confirm`)}`, { email, password });
  }
  requestRecovery(email: string) { return this.call<object>("POST", `/recover?redirect_to=${encodeURIComponent(`${this.cfg.siteUrl}/auth/confirm`)}`, { email }); }
  verifyOtp(tokenHash: string, type: "signup" | "invite" | "recovery" | "email_change" | "magiclink") { return this.call<AuthSession>("POST", "/verify", { token_hash: tokenHash, type }); }
  updatePassword(accessToken: string, password: string) { return this.call<{ id: string }>("PUT", "/user", { password }, accessToken); }
  getUser(accessToken: string) { return this.call<{ id: string; email: string; factors?: Factor[]; banned_until?: string | null }>("GET", "/user", undefined, accessToken); }
  logout(accessToken: string) { return this.call<object>("POST", "/logout?scope=local", undefined, accessToken); }
  enrollTotp(accessToken: string, friendlyName: string) {
    return this.call<{ id: string; type: "totp"; totp: { qr_code: string; secret: string; uri: string } }>("POST", "/factors", { factor_type: "totp", friendly_name: friendlyName }, accessToken);
  }
  unenroll(accessToken: string, factorId: string) { return this.call<object>("DELETE", `/factors/${encodeURIComponent(factorId)}`, undefined, accessToken); }
  challenge(accessToken: string, factorId: string) { return this.call<{ id: string; expires_at: number }>("POST", `/factors/${encodeURIComponent(factorId)}/challenge`, {}, accessToken); }
  /** Returns a new session whose access token carries aal2. */
  verifyFactor(accessToken: string, factorId: string, challengeId: string, code: string) {
    if (!/^\d{6}$/.test(code)) throw new AuthError("Enter the 6-digit code from your authenticator app.", "invalid_code", 400);
    return this.call<AuthSession>("POST", `/factors/${encodeURIComponent(factorId)}/verify`, { challenge_id: challengeId, code }, accessToken);
  }
}
