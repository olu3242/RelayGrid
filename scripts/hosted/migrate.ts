/**
 * Applies supabase/migrations to a hosted database in ONE transaction and records them in Supabase's own history table, so either
 * every pending migration is in or nothing changed. Without --apply it does the same work and rolls back (a rehearsal).
 *
 *   MIGRATE_DATABASE_URL=… DATABASE_CA_CERT="$(cat ca.crt)" SUPABASE_EXPECTED_REF=<project ref> \
 *     npx tsx scripts/hosted/migrate.ts [--archive-legacy] [--apply]
 *
 * --archive-legacy: the December 12 pilot app (branch staging/relay-flow) left tables with the same names as ours. They are moved, with
 * their rows, to the schema legacy_pilot, which no API role can use. Nothing is deleted. Refused if that app ever held real orders.
 * Its log is public (GitHub Actions): it prints counts and names of migrations only.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type pg from "pg";
import { targetClient } from "./target";

const { values: a } = parseArgs({ options: { apply: { type: "boolean", default: false }, "archive-legacy": { type: "boolean", default: false } } });
const DIR = path.join(import.meta.dirname, "../../supabase/migrations");
const LEGACY_VERSIONS = ["20261212051254", "20261212052309", "20261212063744", "20261212073515", "20261212082454", "20261212085409", "20261212091418"];
const LEGACY_TABLES = ["organizations", "organization_memberships", "territories", "delivery_orders", "pilot_events", "pilot_journal"];
const LEGACY_FUNCTIONS = ["accept_pilot_invite", "pilot_available_couriers", "pilot_batch", "pilot_my_orders", "pilot_order_page", "pilot_overview", "pilot_step"];
// the reviewed anonymous surface (tests/db/20_b02_closure.sql)
const ANON_FUNCTIONS = ["check_service_availability", "list_service_coverage", "submit_merchant_interest", "get_tracking", "submit_delivery_feedback", "submit_recipient_note", "stop_recipient_updates", "signup_open", "submit_merchant_application"];

const rows = async <T>(c: pg.Client, sql: string, p: unknown[] = []) => (await c.query(sql, p)).rows as T[];

async function archiveLegacy(c: pg.Client) {
  const [real] = await rows<{ n: number }>(c, "select ((select count(*) from public.delivery_orders) + (select count(*) from public.pilot_journal))::int n");
  if (real!.n > 0) throw new Error("the old pilot holds orders or money records: decide what to do with them first");
  await c.query("create schema legacy_pilot");
  await c.query("revoke all on schema legacy_pilot from public, anon, authenticated");
  const fns = await rows<{ sig: string }>(c, "select format('%I(%s)', proname, pg_get_function_identity_arguments(oid)) sig from pg_proc where pronamespace = 'public'::regnamespace and proname = any($1)", [LEGACY_FUNCTIONS]);
  for (const f of fns) {
    await c.query(`alter function public.${f.sig} set schema legacy_pilot`);
    await c.query(`revoke all on function legacy_pilot.${f.sig} from public, anon, authenticated`);
  }
  for (const t of LEGACY_TABLES) {
    await c.query(`alter table public.${t} set schema legacy_pilot`);
    await c.query(`revoke all on legacy_pilot.${t} from anon, authenticated`);
  }
  console.log(`archived ${LEGACY_TABLES.length} tables and ${fns.length} functions of the old pilot to legacy_pilot`);
}

/** Hosted projects grant API roles far more by default than a plain database, so the result is checked before it is kept. */
async function verify(c: pg.Client) {
  const open = await rows<{ t: string }>(c, "select relname t from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p') and not relrowsecurity");
  if (open.length) throw new Error(`tables without row level security: ${open.map((r) => r.t).join(", ")}`);
  const anon = await rows<{ f: string }>(c, `select distinct proname f from pg_proc p where pronamespace = 'public'::regnamespace and has_function_privilege('anon', oid, 'execute')
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') and proname <> all($1)`, [ANON_FUNCTIONS]);
  if (anon.length) throw new Error(`functions open to anonymous callers without review: ${anon.map((r) => r.f).join(", ")}`);
  const writes = await rows<{ t: string }>(c, `select distinct relname t from pg_class, unnest(array['anon','authenticated']) r where relnamespace = 'public'::regnamespace and relkind in ('r','p')
    and (has_table_privilege(r, oid, 'insert') or has_table_privilege(r, oid, 'delete') or has_table_privilege(r, oid, 'truncate'))`);
  if (writes.length) throw new Error(`tables API roles can write directly: ${writes.map((r) => r.t).join(", ")}`);
  const [n] = await rows<{ n: number }>(c, "select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p')");
  console.log(`verified: ${n!.n} public tables, all with row level security; no direct writes; anonymous functions as reviewed`);
}

async function main() {
  const url = process.env.MIGRATE_DATABASE_URL;
  if (!url) throw new Error("MIGRATE_DATABASE_URL is required (deliberately not DATABASE_URL, so the app's settings are never used by accident)");
  if (url.includes("[YOUR-PASSWORD]")) throw new Error("the database URL still contains [YOUR-PASSWORD]: replace it with the database password");
  const files = readdirSync(DIR).filter((f) => /^\d{14}_\w+\.sql$/.test(f)).sort().map((f) => ({ file: f, version: f.slice(0, 14), name: f.slice(15, -4) }));
  const c = targetClient(url);
  await c.connect();
  let at = "start";
  try {
    await c.query("begin");
    await c.query("set local statement_timeout = 0; set local lock_timeout = '15s'; select pg_advisory_xact_lock(hashtext('relaygrid.migrate'))");
    await c.query("create schema if not exists supabase_migrations");
    await c.query("create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text)");
    const done = (await rows<{ version: string }>(c, "select version from supabase_migrations.schema_migrations order by version")).map((r) => r.version);
    const known = new Set([...files.map((f) => f.version), ...LEGACY_VERSIONS]);
    const foreign = done.filter((v) => !known.has(v));
    if (foreign.length) throw new Error(`the database has migrations this repository does not: ${foreign.join(", ")}`);
    const ours = done.filter((v) => !LEGACY_VERSIONS.includes(v)), pending = files.filter((f) => !done.includes(f.version));
    if (pending.length && ours.length && pending[0]!.version < ours.at(-1)!) throw new Error(`${pending[0]!.file} is older than the newest applied migration: migrations are append-only`);
    if ((await rows(c, "select 1 where to_regclass('public.pilot_events') is not null")).length) {
      at = "archiving the old pilot";
      if (!a["archive-legacy"]) throw new Error("the old pilot's tables are in the way: repeat with --archive-legacy to move them aside");
      await archiveLegacy(c);
    }
    for (const f of pending) {
      at = f.file;
      await c.query(readFileSync(path.join(DIR, f.file), "utf8"));
      await c.query("insert into supabase_migrations.schema_migrations (version, name, statements) values ($1, $2, '{}')", [f.version, f.name]);
    }
    at = "verification";
    await verify(c);
    await c.query(a.apply ? "commit" : "rollback");
    console.log(`${a.apply ? "APPLIED" : "REHEARSED_ROLLED_BACK"}: ${pending.length} migration(s), ${ours.length} already there`);
    if (!a.apply) console.log("nothing was changed; repeat with --apply");
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw new Error(`${at}: ${(e as Error).message} (nothing was changed)`, { cause: e });
  } finally { await c.end(); }
}
main().catch((e: unknown) => { console.error((e as Error).message); process.exit(1); });
