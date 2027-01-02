import { AuthError, SupabaseAuthClient, verifyAccessToken, type AuthSession, type SupabaseAuthConfig } from "@/server/adapters/supabase-auth";
import { signSession, verifySession, type SessionClaims } from "@/server/session";
import type { Q } from "@/server/db";

/**
 * B22 identity lifecycle, provider-neutral. The Next.js glue (auth.ts) supplies a cookie jar; tests supply a map.
 * Both adapters end in the same place: a server-signed rg_session cookie issued only after the DB session gate
 * (account active) agrees, plus an identity_events record. Hosted mode keeps provider tokens in httpOnly cookies
 * for refresh, MFA and sign-out; they never reach client JavaScript.
 */
export const COOKIES = { session: "rg_session", access: "rg_sb_at", refresh: "rg_sb_rt" } as const;
export interface Jar { get(name: string): string | undefined; set(name: string, value: string, maxAgeSeconds: number): void; delete(name: string): void }
export interface IdentityDeps {
  secret: string;
  asUser: <T>(claims: SessionClaims, fn: (q: Q) => Promise<T>) => Promise<T>;
  asService: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
}
export const LOCAL_TTL_SECONDS = 8 * 3600;
const REFRESH_TTL_SECONDS = 30 * 24 * 3600;

interface Gate { allowed: boolean; reason?: string; privileged?: boolean; mfa_required?: boolean }

async function record(deps: IdentityDeps, user: string, event: string, provider: "local" | "supabase", aal: string | null, detail: object = {}) {
  await deps.asService((q) => q("select public.record_identity_event($1, $2, $3, $4, $5)", [user, event, provider, aal, JSON.stringify(detail)]));
}

/** Issue the application session if, and only if, the account may hold one. */
export async function issueSession(deps: IdentityDeps, jar: Jar, claims: SessionClaims, event = "sign_in"): Promise<Gate> {
  const [{ g }] = (await deps.asUser(claims, (q) => q<{ g: Gate }>("select public.session_gate() g"))) as [{ g: Gate }];
  if (!g.allowed) {
    clearSession(jar);
    await record(deps, claims.sub, "sign_in_refused", claims.mode, claims.aal, { reason: g.reason });
    throw new AuthError(g.reason === "account suspended" ? "This account is suspended. Contact Ziplogistics operations." : "This account cannot sign in.", "account_inactive", 403);
  }
  const ttl = Math.max(60, claims.exp - Math.floor(Date.now() / 1000));
  jar.set(COOKIES.session, signSession(claims, deps.secret), ttl);
  await record(deps, claims.sub, event, claims.mode, claims.aal, g.mfa_required && claims.aal !== "aal2" ? { mfa: "required_not_satisfied" } : {});
  return g;
}

export function clearSession(jar: Jar) { for (const c of Object.values(COOKIES)) jar.delete(c); }

export function readSession(jar: Jar, secret: string, mode: "local" | "supabase", now = Date.now()): SessionClaims | null {
  const s = verifySession(jar.get(COOKIES.session), secret, now);
  return s && s.mode === mode ? s : null;
}

// ---------- local adapter (local/CI only; enforced in env()) ----------
export async function signInLocalIdentity(deps: IdentityDeps, jar: Jar, user: { id: string; email: string }) {
  return issueSession(deps, jar, { sub: user.id, email: user.email, aal: "aal1", exp: Math.floor(Date.now() / 1000) + LOCAL_TTL_SECONDS, mode: "local" });
}

// ---------- hosted adapter ----------
export class HostedIdentity {
  constructor(private readonly cfg: SupabaseAuthConfig, readonly client: SupabaseAuthClient, private readonly deps: IdentityDeps) {}

  private claimsFrom(s: AuthSession): SessionClaims {
    const c = verifyAccessToken(s.access_token, this.cfg);
    return { sub: c.sub, email: c.email, aal: c.aal, exp: c.exp, mode: "supabase" };
  }
  private async adopt(jar: Jar, s: AuthSession, event: string) {
    const claims = this.claimsFrom(s);
    const gate = await issueSession(this.deps, jar, claims, event);
    jar.set(COOKIES.access, s.access_token, Math.max(60, claims.exp - Math.floor(Date.now() / 1000)));
    jar.set(COOKIES.refresh, s.refresh_token, REFRESH_TTL_SECONDS);
    return { claims, gate };
  }
  private access(jar: Jar) {
    const at = jar.get(COOKIES.access);
    if (!at) throw new AuthError("Your session has expired. Sign in again.", "session_expired", 401);
    return at;
  }

  async signIn(jar: Jar, email: string, password: string) { return this.adopt(jar, await this.client.signInWithPassword(email, password), "sign_in"); }

  async signUp(email: string, password: string) {
    if (password.length < 12) throw new AuthError("Choose a stronger password (at least 12 characters).", "weak_password", 400);
    // Same answer for an existing account (no enumeration); real problems still surface.
    await this.client.signUp(email, password).catch((e: unknown) => {
      if (!(e instanceof AuthError && ["user_already_exists", "email_exists"].includes(e.code))) throw e;
    });
  }

  /** Rotate the provider session; suspension is re-checked on every refresh. */
  async refresh(jar: Jar) {
    const rt = jar.get(COOKIES.refresh);
    if (!rt) throw new AuthError("Your session has expired. Sign in again.", "session_expired", 401);
    try {
      return await this.adopt(jar, await this.client.refresh(rt), "session_refreshed");
    } catch (e) {
      clearSession(jar);
      throw e;
    }
  }

  async signOut(jar: Jar) {
    const at = jar.get(COOKIES.access), s = readSession(jar, this.deps.secret, "supabase");
    clearSession(jar);
    if (at) await this.client.logout(at).catch(() => undefined);   // revoke provider refresh tokens; local cookies are gone either way
    if (s) await record(this.deps, s.sub, "sign_out", "supabase", s.aal);
  }

  /** Email-link landing (verification, invitation, recovery): verify the token hash, then hold a session. */
  async confirm(jar: Jar, tokenHash: string, type: "signup" | "invite" | "recovery") {
    const r = await this.adopt(jar, await this.client.verifyOtp(tokenHash, type), type === "signup" ? "email_verified" : type === "invite" ? "invite_accepted" : "sign_in");
    return r;
  }
  async setPassword(jar: Jar, password: string) {
    if (password.length < 12) throw new AuthError("Choose a stronger password (at least 12 characters).", "weak_password", 400);
    const s = readSession(jar, this.deps.secret, "supabase");
    await this.client.updatePassword(this.access(jar), password);
    if (s) await record(this.deps, s.sub, "password_changed", "supabase", s.aal);
  }
  async requestRecovery(email: string) {
    // Always the same answer, whether or not the account exists (no enumeration).
    await this.client.requestRecovery(email).catch((e: unknown) => { if (e instanceof AuthError && e.status >= 500) throw e; });
  }

  /** The factor to challenge at a later sign-in. Without this a returning user could only enroll again. */
  async verifiedFactor(jar: Jar): Promise<string | null> {
    const u = await this.client.getUser(this.access(jar));
    return u.factors?.find((x) => x.status === "verified" && x.factor_type === "totp")?.id ?? null;
  }
  async enrollTotp(jar: Jar) {
    const s = readSession(jar, this.deps.secret, "supabase");
    // set-ups that were started and never finished count toward the provider's limit per person: clear them first
    const old = (await this.client.getUser(this.access(jar)).catch(() => null))?.factors?.filter((x) => x.status === "unverified") ?? [];
    await Promise.allSettled(old.map((x) => this.client.unenroll(this.access(jar), x.id)));
    const f = await this.client.enrollTotp(this.access(jar), `Ziplogistics authenticator ${new Date().toISOString()}`);
    if (s) await record(this.deps, s.sub, "mfa_enrolled", "supabase", s.aal, { factor_id: f.id, status: "unverified" });
    return f;
  }
  /** Challenge + verify in one step (TOTP). On success the session is upgraded to aal2. */
  async verifyTotp(jar: Jar, factorId: string, code: string) {
    const at = this.access(jar), s = readSession(jar, this.deps.secret, "supabase");
    try {
      const ch = await this.client.challenge(at, factorId);
      return await this.adopt(jar, await this.client.verifyFactor(at, factorId, ch.id, code), "mfa_verified");
    } catch (e) {
      if (s) await record(this.deps, s.sub, "mfa_failed", "supabase", s.aal, { factor_id: factorId });
      throw e;
    }
  }
}
