import { createHash } from "node:crypto";
import { withService } from "./db";
import { log } from "./log";

/**
 * B41 rate limiting. Subjects (client address, email, token, user) are hashed with a server-side salt before they reach
 * the database, so no raw IP or email is stored. The counter is a shared fixed window in Postgres (no extra service).
 * Fail-open on a database error for availability, but log it; credential scopes fail closed (an attacker who can break the
 * limiter must not get unlimited password guesses).
 */
export type RateScope = "signin_ip" | "signin_account" | "recovery_account" | "interest_ip" | "coverage_ip" | "tracking_ip" | "feedback_token" | "courier_sync_user";
const FAIL_CLOSED: RateScope[] = ["signin_ip", "signin_account", "recovery_account"];

export class RateLimitedError extends Error {
  constructor(public retryAfterSeconds: number) {
    super(`Too many attempts. Try again in ${retryAfterSeconds < 120 ? `${retryAfterSeconds} seconds` : `${Math.ceil(retryAfterSeconds / 60)} minutes`}.`);
  }
}

export function rateSubject(scope: RateScope, raw: string, salt = process.env.RATE_LIMIT_SALT ?? "relaygrid-local"): string {
  return createHash("sha256").update(`${salt}|${scope}|${raw.trim().toLowerCase()}`).digest("hex");
}

/** First address in X-Forwarded-For (set by the hosting proxy), else X-Real-IP, else a constant bucket. */
export function clientAddress(h: Headers): string {
  const xff = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || h.get("x-real-ip")?.trim() || "unknown-client";
}

export async function hit(scope: RateScope, raw: string): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
  try {
    const [r] = await withService(null, (q) => q<{ d: { allowed: boolean; remaining: number; retry_after_seconds: number } }>(
      "select public.rate_limit_hit($1, $2) d", [scope, rateSubject(scope, raw)]));
    return { allowed: r!.d.allowed, remaining: r!.d.remaining, retryAfterSeconds: r!.d.retry_after_seconds };
  } catch (e) {
    log.error("rate limiter unavailable", { scope, error: (e as Error).message });
    return { allowed: !FAIL_CLOSED.includes(scope), remaining: 0, retryAfterSeconds: 60 };
  }
}

/** Throw RateLimitedError when any of the given limits is exceeded (every limit is counted). */
export async function enforce(...limits: [RateScope, string][]): Promise<void> {
  const results = await Promise.all(limits.map(([s, raw]) => hit(s, raw)));
  const denied = results.filter((r) => !r.allowed);
  if (denied.length) throw new RateLimitedError(Math.max(...denied.map((d) => d.retryAfterSeconds)));
}

/** Request headers inside a server action / route handler. */
export async function requestHeaders(): Promise<Headers> {
  const { headers } = await import("next/headers");
  return new Headers(await headers());
}
