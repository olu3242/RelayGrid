/**
 * B113: what a hosted environment still lacks, before anyone tries to start it. Reads setting NAMES and migration versions only;
 * it prints no value, changes nothing and contacts nobody but the database (when a URL is given).
 *
 *   npx tsx scripts/hosted/preflight.ts            # exit 1 while something required is missing
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { SWITCHES, switchMissing, type SwitchKey } from "../../src/server/connection-settings";
import { targetClient } from "./target";

const env = process.env;
const REQUIRED: Record<string, string> = {
  APP_ENV: "staging", DATABASE_URL: "the pooled connection string of the project", DATABASE_CA_CERT: "the project's database certificate", AUTH_MODE: "supabase",
  SESSION_SECRET: "32 or more random characters", RATE_LIMIT_SALT: "32 or more random characters", SUPABASE_URL: "the project address", SUPABASE_ANON_KEY: "publishable key",
  SUPABASE_SERVICE_ROLE_KEY: "server-only key", SUPABASE_EXPECTED_REF: "the project ref, so a wrong project is refused", AUTH_SITE_URL: "the address people open",
  EVIDENCE_BACKEND: "supabase", EVIDENCE_BUCKET: "a private bucket", TRUSTED_PROXY: "vercel on Vercel" };
const WRONG: Record<string, (v: string) => string | null> = {
  APP_ENV: (v) => (v === "staging" ? null : "must be staging (production is not authorized)"), AUTH_MODE: (v) => (v === "supabase" ? null : "must be supabase"),
  EVIDENCE_BACKEND: (v) => (v === "supabase" ? null : "must be supabase"), SESSION_SECRET: (v) => (v.length >= 32 ? null : "is too short"), RATE_LIMIT_SALT: (v) => (v.length >= 32 ? null : "is too short"),
  AUTH_SITE_URL: (v) => (v.startsWith("https://") ? null : "must start with https://") };
let bad = 0;
const line = (ok: boolean | null, text: string) => { if (ok === false) bad++; console.log(`${ok === null ? "  -  " : ok ? "  ok " : "  NO "} ${text}`); };

async function main() {
  console.log("Required settings");
  for (const [k, what] of Object.entries(REQUIRED)) { const v = env[k], wrong = v ? WRONG[k]?.(v) ?? null : null; line(!!v && !wrong, !v ? `${k} is missing: ${what}` : wrong ? `${k} ${wrong}` : k); }

  console.log("\nDatabase");
  const url = env.MIGRATE_DATABASE_URL || env.DATABASE_URL;
  if (!url) line(null, "not checked: no database address in this shell");
  else try {
    const c = targetClient(url); await c.connect();
    try {
      await c.query("set default_transaction_read_only = on");
      const files = readdirSync(path.join(import.meta.dirname, "../../supabase/migrations")).filter((f) => f.endsWith(".sql")).map((f) => f.split("_")[0]!);
      const { rows: [has] } = await c.query<{ t: string | null }>("select to_regclass('supabase_migrations.schema_migrations')::text t");
      const done = new Set(has?.t ? (await c.query<{ version: string }>("select version from supabase_migrations.schema_migrations")).rows.map((r) => r.version) : []);
      const wait = files.filter((f) => !done.has(f));
      line(wait.length === 0, wait.length ? `${wait.length} migration(s) not applied: ${wait.slice(0, 5).join(", ")}${wait.length > 5 ? ", …" : ""}` : `all ${files.length} migrations applied`);
    } finally { await c.end(); }
  } catch (e) { line(false, `could not be read: ${(e as { code?: string }).code ?? (e as Error).message.split("\n")[0]!.replace(/postgres(ql)?:\/\/\S+/g, "<url>")}`); }

  console.log("\nOptional connections (each also has a switch in Settings, off by default)");
  for (const k of Object.keys(SWITCHES) as SwitchKey[]) { let m: string[]; try { m = switchMissing(k); } catch (e) { m = [(e as Error).message]; } line(m.length ? null : true, `${SWITCHES[k].name}${m.length ? `: missing ${m.join(", ")}` : ""}`); }
  line(env.WEBHOOK_SIGNING_KEY && env.WEBHOOK_SIGNING_KEY.length >= 32 ? true : null, `Updates to merchants' systems${env.WEBHOOK_SIGNING_KEY ? "" : ": missing WEBHOOK_SIGNING_KEY"}`);
  line(env.UPTIME_SECRET && env.UPTIME_SECRET.length >= 32 ? true : null, `Outside uptime check${env.UPTIME_SECRET ? "" : ": missing UPTIME_SECRET"}`);
  line(null, "The worker needs the same settings on its own host; this command sees only this shell.");
  console.log(bad ? `\n${bad} thing(s) still missing. Not ready to start.` : "\nEverything required is present. Start it and work through docs/HOSTED-VERIFICATION.md.");
  process.exitCode = bad ? 1 : 0;
}
void main();
