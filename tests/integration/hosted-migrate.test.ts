import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

// scripts/hosted/migrate.ts as the staging workflow runs it, against a database that still holds the old pilot app.
const NAME = `hosted_migrate_${process.pid}`, base = process.env.DATABASE_URL!;
const url = base.replace(/\/[^/?]+\?/, `/${NAME}?`);
const run = (args: string[], env: Record<string, string> = { MIGRATE_DATABASE_URL: url }) => {
  const { DATABASE_URL: _, ...rest } = process.env; void _;
  return promisify(execFile)("npx", ["tsx", "scripts/hosted/migrate.ts", ...args], { env: { ...rest, ...env } as NodeJS.ProcessEnv, timeout: 50_000 })
    .then((r) => ({ code: 0, out: r.stdout + r.stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }));
};
const TOTAL = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).length;
let admin: pg.Client, db: pg.Client;
const one = async (sql: string) => Object.values((await db.query<Record<string, unknown>>(sql)).rows[0]!)[0];

beforeAll(async () => {
  admin = new pg.Client({ connectionString: base }); await admin.connect(); await admin.query(`create database ${NAME} template template0`);
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query(readFileSync("tests/db/00_supabase_shim.sql", "utf8"));
  // the old pilot, reduced to what matters here: same table names, a function, rows, its own migration history
  await db.query(`insert into auth.users values ('00000000-0000-0000-0000-0000000000f1', 'owner@example.test');
    create table public.organizations (id uuid primary key default gen_random_uuid(), name text, kind text); insert into public.organizations (name, kind) values ('Old HQ', 'platform');
    create table public.organization_memberships (organization_id uuid references public.organizations, user_id uuid references auth.users);
    create table public.territories (id uuid primary key); create table public.delivery_orders (id uuid primary key); create table public.pilot_journal (id int); create table public.pilot_events (id int);
    create function public.pilot_step(tenant uuid, details jsonb default '{}') returns int language sql as 'select 1';
    create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
    insert into supabase_migrations.schema_migrations (version) values ('20261212051254'), ('20261212091418');`);
}, 60_000);
afterAll(async () => { await db.end(); await admin.query(`drop database ${NAME} with (force)`); await admin.end(); });

it("refuses to touch the old pilot unless told to, or if it holds orders", async () => {
  expect((await run([])).out).toMatch(/--archive-legacy.*nothing was changed/);
  await db.query("insert into public.delivery_orders values (gen_random_uuid())");
  expect((await run(["--archive-legacy", "--apply"])).out).toMatch(/holds orders or money records.*nothing was changed/);
  await db.query("delete from public.delivery_orders");
}, 60_000);

it("rehearses without a trace, then archives and migrates in one step, then has nothing left to do", async () => {
  const dry = await run(["--archive-legacy"]);
  expect(dry).toMatchObject({ code: 0 }); expect(dry.out).toContain(`REHEARSED_ROLLED_BACK: ${TOTAL} migration(s)`);
  expect(await one("select count(*)::int from pg_namespace where nspname in ('legacy_pilot', 'app_private')")).toBe(0);
  const real = await run(["--archive-legacy", "--apply"]);
  expect(real.out).toContain(`APPLIED: ${TOTAL} migration(s)`); expect(real.out).not.toMatch(/example\.test|Old HQ/);
  expect(await one("select name from legacy_pilot.organizations")).toBe("Old HQ");
  expect(await one("select count(*)::int from public.organizations")).toBe(0);
  expect(await one("select count(*)::int from public.profiles")).toBe(1);                                    // the existing account can sign in
  expect(await one("select has_schema_privilege('authenticated', 'legacy_pilot', 'usage')")).toBe(false);
  expect(await one("select count(*)::int from supabase_migrations.schema_migrations")).toBe(TOTAL + 2);
  expect((await run(["--archive-legacy", "--apply"])).out).toContain(`APPLIED: 0 migration(s), ${TOTAL} already there`);
}, 120_000);

it("refuses unknown history, an unsafe result, the wrong project and an unedited URL", async () => {
  await db.query("create table public.leaky (id int)");
  expect((await run([])).out).toMatch(/without row level security: leaky/);
  await db.query("drop table public.leaky; insert into supabase_migrations.schema_migrations (version) values ('20300101000000')");
  expect((await run([])).out).toMatch(/does not: 20300101000000/);
  const remote = (u: string) => run([], { MIGRATE_DATABASE_URL: u, SUPABASE_EXPECTED_REF: "goodref" });
  expect((await remote("postgresql://postgres.other:pw@aws-0-us-west-2.pooler.supabase.com:5432/postgres?sslmode=verify-full")).out).toMatch(/not project goodref/);
  expect((await remote("postgresql://postgres.goodref:[YOUR-PASSWORD]@aws-0-us-west-2.pooler.supabase.com:5432/postgres")).out).toMatch(/still contains/);
}, 60_000);
