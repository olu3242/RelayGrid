/**
 * One-time bootstrap of a hosted database: HQ organization, its owner and the first territory. The owner must already have
 * signed up and verified their email. Without --apply everything runs in a transaction that is rolled back (a rehearsal).
 * Run as the connection owner (Supabase: `postgres`), with explicit founder approval (docs/RUNBOOKS.md §1).
 *
 *   BOOTSTRAP_DATABASE_URL=… DATABASE_CA_CERT="$(cat ca.crt)" SUPABASE_EXPECTED_REF=<project ref> \
 *     npx tsx scripts/hosted/bootstrap-platform.ts --email <owner> --zips 78201,78205 --reason "<why>" [--apply]
 * Optional: --org "RelayGrid HQ" --territory "San Antonio Central"
 */
import { parseArgs } from "node:util";
import pg from "pg";
import { databaseConfig, isLoopbackDatabase } from "../../src/server/db-config";

const { values: a } = parseArgs({ options: { email: { type: "string" }, zips: { type: "string" }, reason: { type: "string" },
  org: { type: "string", default: "RelayGrid HQ" }, territory: { type: "string", default: "San Antonio Central" }, apply: { type: "boolean", default: false } } });

async function main() {
  const url = process.env.BOOTSTRAP_DATABASE_URL;
  if (!url) throw new Error("BOOTSTRAP_DATABASE_URL is required (deliberately not DATABASE_URL, so the app's settings are never used by accident)");
  if (!a.email || !a.zips || !a.reason) throw new Error("--email, --zips and --reason are required");
  const client = new pg.Client(databaseConfig(url, process.env.DATABASE_CA_CERT));
  if (!isLoopbackDatabase(url)) {
    // direct host: db.<ref>.supabase.co; pooler: user is <role>.<ref>
    const ref = process.env.SUPABASE_EXPECTED_REF;
    if (!ref) throw new Error("SUPABASE_EXPECTED_REF is required, so the wrong project cannot be bootstrapped");
    if (client.host !== `db.${ref}.supabase.co` && !(client.host.endsWith(".pooler.supabase.com") && client.user?.endsWith(`.${ref}`)))
      throw new Error(`the database URL is not project ${ref}`);
  }
  await client.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ r: Record<string, unknown> }>("select app_private.bootstrap_platform($1, $2, $3, $4, $5) r",
      [a.email, a.org, a.territory, a.zips.split(","), a.reason]);
    await client.query(a.apply ? "commit" : "rollback");
    console.log(JSON.stringify({ status: a.apply ? "BOOTSTRAPPED" : "REHEARSED_ROLLED_BACK", ...rows[0]!.r }));
    if (!a.apply) console.log("nothing was changed; repeat with --apply");
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally { await client.end(); }
}
main().catch((e: unknown) => { console.error((e as Error).message); process.exit(1); });
