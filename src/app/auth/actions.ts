"use server";
import { redirect } from "next/navigation";
import { AuthError } from "@/server/adapters/supabase-auth";
import { cookieJar, hostedIdentity } from "@/server/auth";
import { str } from "@/server/action";
import { clientAddress, enforce, RateLimitedError, requestHeaders } from "@/server/rate-limit";

const fail = (path: string, e: unknown): never => {
  const msg = e instanceof AuthError || e instanceof RateLimitedError ? e.message : "Something went wrong. Try again.";
  redirect(`${path}?error=${encodeURIComponent(msg)}`);
};
import { PENDING, type PendingFactor } from "./pending";
import { readLink } from "./confirm/link";

export async function signInHosted(f: FormData) {
  try {
    await enforce(["signin_ip", clientAddress(await requestHeaders())], ["signin_account", str(f, "email")]);
    await hostedIdentity().signIn(await cookieJar(), str(f, "email"), str(f, "password"));
  } catch (e) { fail("/signin", e); }
  redirect("/app");
}

/** The answer never says whether the address already has an account. The invitation, if any, waits in its cookie. */
export async function signUpHosted(f: FormData) {
  const p = str(f, "password");
  if (p !== str(f, "confirm")) redirect("/auth/signup?error=" + encodeURIComponent("The passwords do not match."));
  try {
    // sends an email, so it shares the per-address limit of recovery
    await enforce(["signin_ip", clientAddress(await requestHeaders())], ["recovery_account", str(f, "email")]);
    await hostedIdentity().signUp(str(f, "email"), p);
  } catch (e) { fail("/auth/signup", e); }
  redirect("/signin?ok=" + encodeURIComponent("Check your email for a link to verify your address. If you already have an account, sign in."));
}

/** The button on an emailed link. Invitation and recovery continue to the password step; the provider verifies the code. */
export async function confirmLink(f: FormData) {
  const link = readLink(f.get("token_hash"), f.get("type"));
  if (!link) redirect("/signin?error=" + encodeURIComponent("This link is not valid."));
  try { await hostedIdentity().confirm(await cookieJar(), link.hash, link.type); } catch (e) { fail("/signin", e); }
  redirect(link.type === "signup" ? "/app?ok=" + encodeURIComponent("Email verified.") : "/auth/password");
}

export async function requestRecovery(f: FormData) {
  try {
    await enforce(["signin_ip", clientAddress(await requestHeaders())], ["recovery_account", str(f, "email")]);
    await hostedIdentity().requestRecovery(str(f, "email"));
  } catch (e) { fail("/auth/recover", e); }
  redirect("/auth/recover?ok=" + encodeURIComponent("If that address has an account, a reset link is on its way."));
}

export async function setNewPassword(f: FormData) {
  const p = str(f, "password");
  if (p !== str(f, "confirm")) redirect("/auth/password?error=" + encodeURIComponent("The passwords do not match."));
  try { await hostedIdentity().setPassword(await cookieJar(), p); } catch (e) { fail("/auth/password", e); }
  redirect("/app?ok=" + encodeURIComponent("Password updated."));
}

export async function startMfaEnrollment() {
  const jar = await cookieJar();
  try {
    const f = await hostedIdentity().enrollTotp(jar);
    // Short-lived, httpOnly, server-read only: lets the next page draw the QR code without putting the key in a URL.
    jar.set(PENDING, JSON.stringify({ id: f.id, secret: f.totp.secret } satisfies PendingFactor), 600);
  } catch (e) { fail("/auth/mfa", e); }
  redirect("/auth/mfa");
}

export async function verifyMfa(f: FormData) {
  const jar = await cookieJar();
  try { await hostedIdentity().verifyTotp(jar, str(f, "factor_id"), str(f, "code")); } catch (e) { fail("/auth/mfa", e); }
  jar.delete(PENDING);
  redirect("/app?ok=" + encodeURIComponent("Two-factor verification complete."));
}
