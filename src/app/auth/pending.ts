import { cookieJar } from "@/server/auth";
import { env } from "@/server/env";

export const PENDING = "rg_mfa_pending";

/** Server-only read of the enrollment in progress (never exported as a server action). */
export async function readPendingFactor(): Promise<{ id: string; qr: string; secret: string } | null> {
  if (env().AUTH_MODE !== "supabase") return null;
  const v = (await cookieJar()).get(PENDING);
  try { return v ? (JSON.parse(v) as { id: string; qr: string; secret: string }) : null; } catch { return null; }
}
