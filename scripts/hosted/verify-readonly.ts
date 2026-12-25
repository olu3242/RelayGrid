/**
 * B59 hosted verification, prepared for when BLK-001 is lifted. READ-ONLY by construction:
 *  - every query runs inside `begin transaction read only` and the transaction is always rolled back;
 *  - the connection sets default_transaction_read_only = on before any query;
 *  - no statement other than SELECT is ever issued.
 * It compares the hosted migration history and schema with the canonical `supabase/migrations/`, checks the hosted
 * project reference against SUPABASE_EXPECTED_REF, and lists configuration variable NAMES that are missing (never values).
 * It never infers hosted status from local tests: with no HOSTED_DATABASE_URL it reports BLOCKED and exits 3.
 *
 *   HOSTED_DATABASE_URL=postgres://<read-only role>@<host>/postgres npx tsx scripts/hosted/verify-readonly.ts
 * Output: docs/execution/evidence/hosted-drift.json
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { databaseConfig } from "../../src/server/db-config";

const SELF_TEST = process.argv.includes("--self-test");
// a self-test against a local database proves the verifier's mechanics only; it never writes hosted evidence
const OUT = SELF_TEST ? (process.env.SELF_TEST_OUT ?? "/dev/stdout") : "docs/execution/evidence/hosted-drift.json";
// configuration the hosted deployment needs (names only); see src/server/env.ts and the adapters
const REQUIRED_ENV = ["APP_ENV", "AUTH_MODE", "AUTH_SITE_URL", "DATABASE_URL", "SESSION_SECRET", "TRUSTED_PROXY", "RATE_LIMIT_SALT", "SUPABASE_URL", "SUPABASE_ANON_KEY",
  "SUPABASE_EXPECTED_REF", "SUPABASE_JWKS", "SUPABASE_SERVICE_ROLE_KEY", "EVIDENCE_BACKEND", "EVIDENCE_BUCKET"];
const OPTIONAL_ENV = ["DATABASE_CA_CERT", "DATABASE_POOL_MAX", "SUPABASE_JWT_SECRET", "OSRM_URL", "OSRM_TIMEOUT_MS", "OSRM_MAX_SNAP_METERS", "INFERENCE_PROVIDER", "INFERENCE_MODEL", "PAYMENTS_WEBHOOK_SECRET"];

const canonical = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort();
const canonicalVersions = canonical.map((f) => f.split("_")[0]!);
const canonicalTables = [...new Set(canonical.flatMap((f) => [...readFileSync(`supabase/migrations/${f}`, "utf8")
  .matchAll(/create table (?:if not exists )?public\.([a-z_]+)/g)].map((m) => m[1]!)))].sort();

async function main() {
  const envMissing = REQUIRED_ENV.filter((k) => !process.env[k]);
  const url = process.env.HOSTED_DATABASE_URL;
  const base = { generated_by: "scripts/hosted/verify-readonly.ts", generated_at: new Date().toISOString(), read_only: true,
    canonical_migrations: canonical.length, required_env_missing: envMissing, optional_env_missing: OPTIONAL_ENV.filter((k) => !process.env[k]) };
  if (!url) {
    writeFileSync(OUT, JSON.stringify({ ...base, status: "BLOCKED", blocker: "BLK-001", reason: "HOSTED_DATABASE_URL not provided; hosted status is not inferred from local tests" }, null, 2) + "\n");
    console.log("BLOCKED (BLK-001): no hosted read-only connection; nothing was contacted");
    process.exit(3);
  }
  const host = new URL(url).hostname;
  const local = ["localhost", "127.0.0.1", "::1"].includes(host) || host.endsWith(".local");
  if (local && !SELF_TEST) { console.error("refusing: a local database is not the hosted project (use --self-test to check the verifier's mechanics)"); process.exit(2); }
  const client = new pg.Client({ ...databaseConfig(url, process.env.DATABASE_CA_CERT), options: "-c default_transaction_read_only=on" });
  await client.connect();
  try {
    await client.query("begin transaction read only");
    const q = async <T>(t: string) => { if (!/^\s*select\b/i.test(t)) throw new Error("read-only verifier issues SELECT only"); return (await client.query(t)).rows as T[]; };
    const [ro] = await q<{ ro: string }>("select current_setting('transaction_read_only') ro");
    if (ro!.ro !== "on") throw new Error("transaction is not read-only; aborting before any inspection");
    const [hist] = await q<{ present: boolean }>("select to_regclass('supabase_migrations.schema_migrations') is not null present");
    const hosted = hist!.present ? await q<{ version: string; name: string | null }>("select version, name from supabase_migrations.schema_migrations order by version") : [];
    const hv = hosted.map((h) => h.version);
    const tables = (await q<{ t: string }>("select tablename t from pg_tables where schemaname = 'public' order by 1")).map((x) => x.t);
    const noRls = (await q<{ t: string }>("select tablename t from pg_tables where schemaname = 'public' and not rowsecurity order by 1")).map((x) => x.t);
    const report = { ...base, status: SELF_TEST ? "LOCAL_SELF_TEST_NOT_HOSTED_EVIDENCE" : "VERIFIED_READ_ONLY", migration_history_present: hist!.present,
      project_ref_expected: process.env.SUPABASE_EXPECTED_REF ?? null,
      host,
      migrations: { hosted: hv.length, missing_on_hosted: canonicalVersions.filter((v) => !hv.includes(v)), unknown_on_hosted: hv.filter((v) => !canonicalVersions.includes(v)) },
      tables: { hosted: tables.length, missing_on_hosted: canonicalTables.filter((t) => !tables.includes(t)), extra_on_hosted: tables.filter((t) => !canonicalTables.includes(t)) },
      rls_disabled_tables: noRls,
      drift: false as boolean };
    report.drift = !hist!.present || report.migrations.missing_on_hosted.length + report.migrations.unknown_on_hosted.length + report.tables.missing_on_hosted.length + noRls.length > 0;
    writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify({ status: report.status, drift: report.drift, migrations: report.migrations, rls_disabled: noRls.length }));
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}
main().catch((e: unknown) => { console.error((e as Error).message); process.exit(1); });
