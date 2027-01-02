import type { NextRequest } from "next/server";
import { AuthError } from "@/server/adapters/supabase-auth";
import { cookieJar, hostedIdentity } from "@/server/auth";
import { redirectLocal } from "@/server/redirect";

// Rotates the hosted session (server components cannot write cookies). Suspension is re-checked by the session gate.
export async function GET(req: NextRequest) {
  const next = req.nextUrl.searchParams.get("next") ?? "/app";
  const safe = next.startsWith("/app") || next === "/auth/mfa" ? next : "/app";
  try {
    await hostedIdentity().refresh(await cookieJar());
  } catch (e) {
    return redirectLocal("/signin?error=" + encodeURIComponent(e instanceof AuthError ? e.message : "Your session has expired. Sign in again."));
  }
  return redirectLocal(safe);
}
