import { createHash, timingSafeEqual } from "node:crypto";

/** The outside checker's key. Unset or short = the address does not exist. */
export function verifyUptimeKey(header: string | null, secret = process.env.UPTIME_SECRET): boolean {
  if (!secret || secret.length < 32) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(header ?? ""), h(`Bearer ${secret}`));
}
