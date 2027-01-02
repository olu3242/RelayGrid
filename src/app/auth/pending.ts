import { cookieJar } from "@/server/auth";
import { env } from "@/server/env";

/** Only the id and the key: a browser silently drops a cookie over about 4 kB, and the provider's QR picture alone is several times that. */
export type PendingFactor = { id: string; secret: string };
export const PENDING = "rg_mfa_pending";

/** Server-only read of the enrollment in progress (never exported as a server action). */
export async function readPendingFactor(): Promise<PendingFactor | null> {
  if (env().AUTH_MODE !== "supabase") return null;
  const v = (await cookieJar()).get(PENDING);
  try { return v ? (JSON.parse(v) as PendingFactor) : null; } catch { return null; }
}
