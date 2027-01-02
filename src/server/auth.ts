import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { env } from "./env";
import { type SessionClaims } from "./session";
import { localIdentityLookup, withService, withUser, type Q } from "./db";
import { SupabaseAuthClient, supabaseAuthConfig } from "./adapters/supabase-auth";
import { COOKIES, HostedIdentity, readSession, signInLocalIdentity, clearSession, type IdentityDeps, type Jar } from "./services/identity";

/**
 * Next.js glue for the B22 identity service. AUTH_MODE selects exactly one adapter:
 *  - local    : synthetic accounts, local/CI only (env() refuses it elsewhere)
 *  - supabase : Supabase Auth; misconfiguration throws at startup, never falls back to local
 */
const deps = (): IdentityDeps => ({
  secret: env().SESSION_SECRET,
  asUser: (c, fn) => withUser({ sub: c.sub, email: c.email, aal: c.aal }, fn),
  asService: (fn) => withService(null, fn),
});

export async function cookieJar(): Promise<Jar> {
  const jar = await cookies();
  const secure = env().APP_ENV !== "local" && env().APP_ENV !== "ci";
  return {
    get: (n) => jar.get(n)?.value,
    set: (n, v, maxAge) => jar.set(n, v, { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge }),
    delete: (n) => jar.delete(n),
  };
}

let hosted: HostedIdentity | null = null;
export function hostedIdentity(): HostedIdentity {
  if (env().AUTH_MODE !== "supabase") throw new Error("Hosted authentication is not enabled (AUTH_MODE=local)");
  if (!hosted) { const cfg = supabaseAuthConfig(process.env); hosted = new HostedIdentity(cfg, new SupabaseAuthClient(cfg), deps()); }
  return hosted;
}

export async function getSession(): Promise<SessionClaims | null> {
  return readSession(await cookieJar(), env().SESSION_SECRET, env().AUTH_MODE);
}

/** Only for what a public page offers: true also when the short access token ran out but can be renewed. Never a permission. */
export async function signedIn(): Promise<boolean> {
  return !!(await getSession()) || (env().AUTH_MODE === "supabase" && !!(await cookieJar()).get(COOKIES.refresh));
}

export async function requireSession(next = "/app"): Promise<SessionClaims> {
  const s = await getSession();
  if (s) return s;
  // Hosted access tokens are short-lived: rotate through the refresh handler (cookies can only be written there).
  if (env().AUTH_MODE === "supabase" && (await cookieJar()).get(COOKIES.refresh)) redirect(`/auth/refresh?next=${encodeURIComponent(next)}`);
  redirect("/signin");
}

/** Run a unit of work as the signed-in user (RLS + RPC guards apply). */
export async function asUser<T>(fn: (q: Q, s: SessionClaims) => Promise<T>): Promise<T> {
  const s = await requireSession();
  return withUser({ sub: s.sub, email: s.email, aal: s.aal }, (q) => fn(q, s));
}

/** Local development sign-in (AUTH_MODE=local, APP_ENV local/ci only — enforced in env()). */
export async function signInLocal(email: string): Promise<boolean> {
  if (env().AUTH_MODE !== "local") throw new Error("Local sign-in is disabled: AUTH_MODE is not local");
  const u = await localIdentityLookup(email);
  if (!u) return false;
  await signInLocalIdentity(deps(), await cookieJar(), u);
  return true;
}

export async function signOut() {
  const jar = await cookieJar();
  if (env().AUTH_MODE === "supabase") return hostedIdentity().signOut(jar);
  const s = readSession(jar, env().SESSION_SECRET, "local");
  clearSession(jar);
  if (s) await withService(null, (q) => q("select public.record_identity_event($1, 'sign_out', 'local', $2)", [s.sub, s.aal]));
}
