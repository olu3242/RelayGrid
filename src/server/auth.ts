import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { env } from "./env";
import { signSession, verifySession, type SessionClaims } from "./session";
import { localIdentityLookup, withUser, type Q } from "./db";

const COOKIE = "rg_session";
const TTL_SECONDS = 8 * 3600;

export async function getSession(): Promise<SessionClaims | null> {
  const jar = await cookies();
  const s = verifySession(jar.get(COOKIE)?.value, env().SESSION_SECRET);
  return s && s.mode === env().AUTH_MODE ? s : null;
}

export async function requireSession(): Promise<SessionClaims> {
  const s = await getSession();
  if (!s) redirect("/signin");
  return s;
}

/** Run a unit of work as the signed-in user (RLS + RPC guards apply). */
export async function asUser<T>(fn: (q: Q, s: SessionClaims) => Promise<T>): Promise<T> {
  const s = await requireSession();
  return withUser({ sub: s.sub, email: s.email, aal: s.aal }, (q) => fn(q, s));
}

/**
 * Local development sign-in (AUTH_MODE=local, APP_ENV local/ci only — enforced in env()). Accepts any existing
 * local account by email; there is no password because local accounts are synthetic. Hosted auth (Supabase) is
 * BLOCKED on BLK-001 and deliberately not simulated here.
 */
export async function signInLocal(email: string): Promise<boolean> {
  if (env().AUTH_MODE !== "local") throw new Error("Hosted authentication adapter not configured (BLK-001)");
  const u = await localIdentityLookup(email);
  if (!u) return false;
  const token = signSession({ sub: u.id, email: u.email, aal: "aal1", exp: Math.floor(Date.now() / 1000) + TTL_SECONDS, mode: "local" }, env().SESSION_SECRET);
  (await cookies()).set(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: env().APP_ENV !== "local" && env().APP_ENV !== "ci", path: "/", maxAge: TTL_SECONDS });
  return true;
}

export async function signOut() {
  (await cookies()).delete(COOKIE);
}
