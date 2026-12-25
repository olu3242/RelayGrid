import type { NextRequest } from "next/server";
import { cookieJar, getSession } from "@/server/auth";
import { redirectLocal } from "@/server/redirect";
import { env } from "@/server/env";
import { INVITE_CODE, INVITE_COOKIE } from "@/server/invite";

// Invitation link: remember the code across sign-up and email verification, then continue. Opening it joins nothing; the
// person confirms on /app/join, and the code works only for the email address it was issued to.
export async function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const to = (p: string) => redirectLocal(p, { "referrer-policy": "no-referrer" });
  if (!INVITE_CODE.test(code)) return to("/signin?error=" + encodeURIComponent("This invitation link is not valid."));
  (await cookieJar()).set(INVITE_COOKIE, code, 24 * 3600);
  if (await getSession()) return to("/app/join");
  return to(env().AUTH_MODE === "supabase" ? "/auth/signup" : "/signin");
}
