import { isIP } from "node:net";
import pg from "pg";
import { z } from "zod";
import { supabaseAuthConfig } from "./adapters/supabase-auth";
import { proxyTrust } from "./client-address";

// APP_ENV and AUTH_MODE have no default: a host that forgot them must refuse to start, not become a passwordless local install.
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  AUTH_MODE: z.enum(["local", "supabase"], { error: "AUTH_MODE is required: local | supabase (local is for local/CI only)" }),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be >= 32 chars"),
  EVIDENCE_DIR: z.string().default(".data"),
  APP_ENV: z.enum(["local", "ci", "staging", "production"], { error: "APP_ENV is required: local | ci | staging | production" }),
});
export type Env = z.infer<typeof Env>;

/** True when pg would connect to this machine (unix socket or loopback). Asks pg itself, so ?host= and PGHOST count too. */
export function isLoopbackDatabase(connectionString: string): boolean {
  let host: string;
  try { host = new pg.Client({ connectionString }).host; } catch { return false; }
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h.startsWith("/") || h === "localhost" || h === "::1" || (isIP(h) === 4 && h.startsWith("127."));
}

let cached: Env | null = null;
export function env(): Env {
  if (cached) return cached;
  const e = Env.parse(process.env);
  // Local sign-in is a development adapter only: it can never run in production (NO-GO production deployment).
  if (e.AUTH_MODE === "local" && e.APP_ENV !== "ci" && e.APP_ENV !== "local") {
    throw new Error("AUTH_MODE=local is forbidden outside local/CI environments");
  }
  // Even an explicit APP_ENV=local cannot put passwordless sign-in in front of a hosted database.
  if (e.AUTH_MODE === "local" && !isLoopbackDatabase(e.DATABASE_URL)) {
    throw new Error("AUTH_MODE=local requires a database on this machine (localhost or a unix socket); use AUTH_MODE=supabase for a hosted database");
  }
  if (e.APP_ENV === "production") throw new Error("Production deployment is not authorized (NO-GO)");
  // Hosted identity fails closed at startup: never a silent fallback to synthetic local identities.
  if (e.AUTH_MODE === "supabase") supabaseAuthConfig(process.env);
  // B81 (L19): hosted environments must say which proxy header is trustworthy and use a real rate-limit salt.
  proxyTrust(process.env);
  if (e.APP_ENV !== "local" && e.APP_ENV !== "ci" && (process.env.RATE_LIMIT_SALT ?? "").length < 32) {
    throw new Error("RATE_LIMIT_SALT (>= 32 chars) is required outside local/CI");
  }
  cached = e;
  return e;
}
