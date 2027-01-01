import pg from "pg";
import { afterAll } from "vitest";

/**
 * B57 fixture isolation. Every integration test FILE runs against its own database, cloned from the freshly migrated and
 * seeded template that scripts/with-db.sh builds (`CREATE DATABASE ... TEMPLATE relaygrid`). Files share no state, so they
 * pass individually, in any order and in parallel. Steps inside one file that deliberately build on each other (a scenario
 * such as G49's operating day) stay in one file and run in declaration order.
 */
const base = process.env.DATABASE_URL;
if (!base) throw new Error("DATABASE_URL is not set: run integration tests through scripts/with-db.sh");
const url = new URL(base);
const template = url.pathname.slice(1);
const name = `rg_t_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
const admin = () => { const u = new URL(base); u.pathname = "/postgres"; return new pg.Client({ connectionString: u.toString() }); };

const c = admin();
await c.connect();
await c.query(`create database ${name} template ${pg.escapeIdentifier(template)}`);
await c.end();
url.pathname = `/${name}`;
process.env.DATABASE_URL = url.toString();
process.env.RG_TEST_DATABASE = name;

afterAll(async () => {
  await (await import("@/server/db")).closePool();
  const d = admin();
  await d.connect();
  // pool.end() resolves before its sockets have closed; dropping at once killed a closing connection now and then ("57P01", tests all green)
  for (let i = 0; i < 40 && (await d.query("select 1 from pg_stat_activity where datname = $1", [name])).rowCount; i++) await new Promise((r) => setTimeout(r, 50));
  await d.query(`drop database if exists ${name} with (force)`);
  await d.end();
});
