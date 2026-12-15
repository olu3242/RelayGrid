import { NextResponse, type NextRequest } from "next/server";
import { AuthError } from "@/server/adapters/supabase-auth";
import { cookieJar, hostedIdentity } from "@/server/auth";

// Email-link landing for verification, invitation and recovery (Supabase token_hash flow). Invitation and recovery
// continue to the set-password step; nothing here trusts the link beyond what the provider verifies.
export async function GET(req: NextRequest) {
  const u = req.nextUrl, tokenHash = u.searchParams.get("token_hash") ?? "", type = u.searchParams.get("type") ?? "";
  const to = (p: string) => NextResponse.redirect(new URL(p, u.origin));
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(tokenHash) || !["signup", "invite", "recovery"].includes(type)) return to("/signin?error=" + encodeURIComponent("This link is not valid."));
  try {
    await hostedIdentity().confirm(await cookieJar(), tokenHash, type as "signup" | "invite" | "recovery");
  } catch (e) {
    return to("/signin?error=" + encodeURIComponent(e instanceof AuthError ? e.message : "This link could not be verified."));
  }
  return to(type === "signup" ? "/app?ok=" + encodeURIComponent("Email verified.") : "/auth/password");
}
