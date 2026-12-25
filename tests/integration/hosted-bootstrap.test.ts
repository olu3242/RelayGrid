import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { expect, it } from "vitest";

// The bootstrap and worker commands as an operator runs them. SQL rules are covered in tests/db/99_platform_bootstrap.sql.
const run = async (script: string, args: string[], env: Record<string, string>) => {
  const { DATABASE_URL: _, ...rest } = process.env; void _;
  return promisify(execFile)("npx", ["tsx", script, ...args], { env: { ...rest, ...env } as NodeJS.ProcessEnv, timeout: 25_000 })
    .then((r) => ({ code: 0, out: r.stdout + r.stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }));
};
const BOOT = "scripts/hosted/bootstrap-platform.ts";
const ARGS = ["--email", "hq@relaygrid.test", "--zips", "78205,78209", "--reason", "integration rehearsal"];

it("rehearses by default, applies once with --apply, then refuses", async () => {
  const url = process.env.DATABASE_URL!, db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    // this database carries the demo seed: drop its organizations so it looks freshly migrated, identities kept
    await db.query("set session_replication_role = replica");
    await db.query("delete from public.territory_service_areas; delete from public.territories; delete from public.organization_memberships; delete from public.organizations");
    const orgs = async () => (await db.query<{ n: number }>("select count(*)::int n from public.organizations")).rows[0]!.n;
    const dry = await run(BOOT, ARGS, { BOOTSTRAP_DATABASE_URL: url });
    expect(dry.out).toMatch(/REHEARSED_ROLLED_BACK/);
    expect(await orgs()).toBe(0);
    const real = await run(BOOT, [...ARGS, "--apply"], { BOOTSTRAP_DATABASE_URL: url });
    expect(real).toMatchObject({ code: 0 });
    expect(real.out).toMatch(/BOOTSTRAPPED/);
    expect(real.out).not.toContain("hq@relaygrid.test");
    expect(await orgs()).toBe(1);
    const again = await run(BOOT, [...ARGS, "--apply"], { BOOTSTRAP_DATABASE_URL: url });
    expect(again).toMatchObject({ code: 1 });
    expect(again.out).toMatch(/already bootstrapped/);
  } finally { await db.end(); }
}, 60_000);

it("refuses the wrong hosted project before connecting", async () => {
  const remote = (host: string, user = "postgres") => ({ BOOTSTRAP_DATABASE_URL: `postgresql://${user}:pw@${host}/postgres?sslmode=verify-full`, SUPABASE_EXPECTED_REF: "goodref" });
  const [none, direct, pooler, plain] = await Promise.all([
    run(BOOT, ARGS, {}),
    run(BOOT, ARGS, remote("db.otherref.supabase.co")),
    run(BOOT, ARGS, remote("aws-0-us-east-1.pooler.supabase.com:5432", "postgres.otherref")),
    run(BOOT, ARGS, { BOOTSTRAP_DATABASE_URL: "postgresql://postgres:pw@db.goodref.supabase.co/postgres", SUPABASE_EXPECTED_REF: "goodref" }),
  ]);
  expect(none.out).toMatch(/BOOTSTRAP_DATABASE_URL is required/);
  for (const r of [direct, pooler]) expect(r.out).toMatch(/not project goodref/);
  expect(plain.out).toMatch(/requires verified TLS/);
  for (const r of [none, direct, pooler, plain]) expect(r.code).toBe(1);
}, 60_000);

it("a misconfigured worker exits instead of logging the same error forever", async () => {
  const r = await run("src/server/worker.ts", [], { DATABASE_URL: process.env.DATABASE_URL!, APP_ENV: "staging", AUTH_MODE: "local" });
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/worker crashed/);
  expect(r.out).toMatch(/forbidden outside local/);
}, 60_000);
