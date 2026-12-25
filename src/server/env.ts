import { z } from "zod";
import { supabaseAuthConfig } from "./adapters/supabase-auth";
import { proxyTrust } from "./client-address";
import { directionsLink, geocoderFromEnv } from "./adapters/routing";
import { databaseConfig, isLoopbackDatabase } from "./db-config";

// APP_ENV and AUTH_MODE have no default: a host that forgot them must refuse to start, not become a passwordless local install.
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // Per process. Serverless hosts run many instances, so keep it small there (docs/RUNBOOKS.md §1).
  DATABASE_POOL_MAX: z.preprocess((v) => v || undefined, z.coerce.number({ error: "DATABASE_POOL_MAX must be a whole number from 1 to 50" }).int().min(1).max(50).default(10)),
  AUTH_MODE: z.enum(["local", "supabase"], { error: "AUTH_MODE is required: local | supabase (local is for local/CI only)" }),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be >= 32 chars"),
  EVIDENCE_DIR: z.string().default(".data"),
  APP_ENV: z.enum(["local", "ci", "staging", "production"], { error: "APP_ENV is required: local | ci | staging | production" }),
});
export type Env = z.infer<typeof Env>;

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
  databaseConfig(e.DATABASE_URL, process.env.DATABASE_CA_CERT);
  geocoderFromEnv(process.env);
  directionsLink("", null, process.env);
  // Hosted identity fails closed at startup: never a silent fallback to synthetic local identities.
  if (e.AUTH_MODE === "supabase") supabaseAuthConfig(process.env);
  // B81 (L19): hosted environments must say which proxy header is trustworthy and use a real rate-limit salt.
  proxyTrust(process.env);
  if (e.APP_ENV !== "local" && e.APP_ENV !== "ci" && (process.env.RATE_LIMIT_SALT ?? "").length < 32) {
    throw new Error("RATE_LIMIT_SALT (>= 32 chars) is required outside local/CI");
  }
  // Hosted disks are temporary: evidence written to one is lost on the next deploy, so there is no local fallback.
  if (e.APP_ENV !== "local" && e.APP_ENV !== "ci") {
    if (process.env.EVIDENCE_BACKEND !== "supabase") throw new Error("EVIDENCE_BACKEND=supabase is required outside local/CI");
    const missing = ["SUPABASE_SERVICE_ROLE_KEY", "EVIDENCE_BUCKET"].filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`Evidence storage is not configured: missing ${missing.join(", ")}`);
  }
  cached = e;
  return e;
}
