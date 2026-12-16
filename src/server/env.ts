import { z } from "zod";
import { supabaseAuthConfig } from "./adapters/supabase-auth";
import { proxyTrust } from "./client-address";

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  AUTH_MODE: z.enum(["local", "supabase"]).default("local"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be >= 32 chars"),
  EVIDENCE_DIR: z.string().default(".data"),
  APP_ENV: z.enum(["local", "ci", "staging", "production"]).default("local"),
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
