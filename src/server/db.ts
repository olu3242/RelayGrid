import pg from "pg";
import { env } from "./env";
import { databaseConfig } from "./db-config";
import { currentCorrelation } from "./context";

/**
 * Database access mirrors PostgREST: each unit of work runs in one transaction under the Supabase role it is
 * entitled to (anon / authenticated / service_role) with JWT claims set locally, so RLS and every RPC guard apply
 * exactly as they do for any other client. There is no privileged shortcut for UI code.
 */
let pool: pg.Pool | null = null;
function getPool() {
  if (!pool) {
    const e = env();
    pool = new pg.Pool({ ...databaseConfig(e.DATABASE_URL, process.env.DATABASE_CA_CERT), max: e.DATABASE_POOL_MAX, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000, keepAlive: true });
    // B57: an idle client losing its connection (database restart, failover, admin shutdown) emits 'error' on the pool;
    // unhandled, that crashes the process. The client is discarded by pg; the next query opens a new one.
    pool.on("error", (e) => console.error(JSON.stringify({ level: "error", msg: "database pool client error", error: e.message, at: new Date().toISOString() })));
  }
  return pool;
}
export async function closePool() {
  await pool?.end();
  pool = null;
}

export type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/**
 * B103: no unit of work may wait forever. Set per transaction (not per connection), so a transaction pooler keeps them too.
 * A statement over its limit fails like any other error: the transaction rolls back and the caller reports or retries it.
 */
export const LIMITS = { user: { statement: 30, lock: 10, idle: 60 }, service: { statement: 60, lock: 15, idle: 120 } };
const limitsSql = (l: { statement: number; lock: number; idle: number }) =>
  `set local statement_timeout = '${l.statement}s'; set local lock_timeout = '${l.lock}s'; set local idle_in_transaction_session_timeout = '${l.idle}s'`;

export interface Actor { sub: string; email?: string; aal?: "aal1" | "aal2" }

async function tx<T>(limits: keyof typeof LIMITS, setup: (c: pg.PoolClient) => Promise<void>, fn: (q: Q) => Promise<T>): Promise<T> {
  const cid = await currentCorrelation();
  const client = await getPool().connect();
  // B68: a connection lost while checked out (database restart, admin kill) emits 'error' on the client, not the pool;
  // unhandled, that crashes the process. Record it, fail this unit of work, and destroy the client instead of reusing it.
  let lost: Error | null = null;
  const onError = (e: Error) => { lost = e; console.error(JSON.stringify({ level: "error", msg: "database connection lost", error: e.message, at: new Date().toISOString() })); };
  client.on("error", onError);
  try {
    await client.query(`begin; ${limitsSql(LIMITS[limits])}`);
    if (cid) await client.query("select set_config('app.correlation_id', $1, true)", [cid]);    // B39: stamped on audit/order/outbox rows
    await setup(client);
    const q: Q = async (sql, params) => (await client.query(sql, params as unknown[])).rows;
    const out = await fn(q);
    await client.query("commit");
    return out;
  } catch (e) {
    if (!lost) await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.off("error", onError);
    client.release(lost ?? undefined);
  }
}

/**
 * Run a query whose failure must not fail the surrounding unit of work, returning `fallback` instead. A bare `.catch()` on q()
 * cannot do this: PostgreSQL rejects every later statement in the transaction once one has failed. The savepoint undoes only
 * this work. Await it before issuing other queries on the same q. The failure is logged, so a fallback is never silent.
 */
export async function optional<T>(q: Q, label: string, fallback: T, fn: (q: Q) => Promise<T>): Promise<T> {
  await q("savepoint optional_query");
  let out: T;
  try {
    out = await fn(q);
  } catch (e) {
    // If the connection itself is gone this throws too, and the whole unit of work fails as it should.
    await q("rollback to savepoint optional_query");
    await q("release savepoint optional_query");
    const err = e as { message?: string; code?: string };
    console.warn(JSON.stringify({ level: "warn", msg: "optional query failed", query: label, code: err.code, error: err.message, at: new Date().toISOString() }));
    return fallback;
  }
  await q("release savepoint optional_query");
  return out;
}

export function withUser<T>(actor: Actor, fn: (q: Q) => Promise<T>) {
  return tx("user", async (c) => {
    const claims = JSON.stringify({ sub: actor.sub, email: actor.email, aal: actor.aal ?? "aal1", role: "authenticated" });
    await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [claims, actor.sub]);
    await c.query("set local role authenticated");
  }, fn);
}

export function withAnon<T>(fn: (q: Q) => Promise<T>) {
  return tx("user", async (c) => {
    await c.query("select set_config('request.jwt.claims', '{\"role\":\"anon\"}', true), set_config('request.jwt.claim.sub', '', true)");
    await c.query("set local role anon");
  }, fn);
}

/** Trusted server path (workers, planners). `actor` attributes the action for audit; null = system. */
export function withService<T>(actor: string | null, fn: (q: Q) => Promise<T>) {
  return tx("service", async (c) => {
    await c.query("select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true), set_config('app.actor_user_id', $1, true)", [actor ?? ""]);
    await c.query("set local role service_role");
  }, fn);
}

/**
 * Local auth adapter only: resolve a synthetic account by email. auth.users is not readable by API roles (as in
 * hosted Supabase, where GoTrue owns it), so this one read-only lookup runs as the connection owner. It refuses to
 * run unless AUTH_MODE=local and APP_ENV is local/ci; the hosted adapter replaces it (BLK-001).
 */
export async function localIdentityLookup(email: string): Promise<{ id: string; email: string } | null> {
  const e = env();
  if (e.AUTH_MODE !== "local" || (e.APP_ENV !== "local" && e.APP_ENV !== "ci")) throw new Error("Local identity lookup is disabled in this environment");
  const { rows } = await getPool().query<{ id: string; email: string }>(
    "select u.id::text, u.email from auth.users u left join public.profiles p on p.id = u.id where lower(u.email) = lower($1) and coalesce(p.account_status,'active') = 'active' limit 1",
    [email.trim()],
  );
  return rows[0] ?? null;
}

/** Map Postgres errors to a user-safe message (RPC guards raise human-readable messages). */
export function dbErrorMessage(e: unknown): string {
  const err = e as { message?: string; code?: string };
  if (err?.code === "42501" && /permission denied/.test(err.message ?? "")) return "You do not have permission to do that.";
  return (err?.message ?? "Unexpected error").replace(/^FAIL: /, "");
}
