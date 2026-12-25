import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import pg from "pg";
import { closePool } from "@/server/db";
import { claimEvents, handleClaimed, shutdown } from "@/server/worker";

/**
 * B49 — worker lifecycle. A stopping worker hands back events it claimed but never started (attempt refunded), and the real
 * `npm run worker` process drains and exits 0 on SIGTERM. Crash recovery (expired leases) is covered in SQL (99_b49).
 */
// app_private is not readable by service_role (by design); test setup and assertions use the local superuser connection.
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const svc = async <T>(sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows as T[];

describe("B49 worker shutdown", () => {
  afterAll(async () => { shutdown.requested = false; await closePool(); await admin.end(); });

  it("a shutdown request releases claimed-but-unstarted events with their attempt refunded", async () => {
    // park other pending events for the duration of this check (restored below), so the claim sees only ours
    await svc("update app_private.outbox set next_attempt_at = next_attempt_at + interval '100 years' where status = 'pending'");
    for (const a of ["s1", "s2", "s3"]) await svc("select app_private.emit('test.shutdown', null, $1, '{}')", [a]);
    const claimed = await claimEvents(10, "worker.test-shutdown");
    expect(claimed.map((e) => e.aggregate_id).sort()).toEqual(["s1", "s2", "s3"]);
    shutdown.requested = true;
    const r = await handleClaimed(claimed, "worker.test-shutdown");
    shutdown.requested = false;
    expect(r).toMatchObject({ done: 0, failed: 0, released: 3 });
    const rows = await svc<{ status: string; attempts: number; claimed_by: string | null }>(
      "select status, attempts, claimed_by from app_private.outbox where topic = 'test.shutdown'");
    expect(rows.every((x) => x.status === "pending" && x.attempts === 0 && x.claimed_by === null)).toBe(true);
    // and a normal run then completes them (no handler for this topic: completed as skipped)
    const again = await handleClaimed(await claimEvents(10, "worker.test-shutdown"), "worker.test-shutdown");
    expect(again).toMatchObject({ done: 3, skipped: 3, released: 0 });
    await svc("update app_private.outbox set next_attempt_at = next_attempt_at - interval '100 years' where status = 'pending' and next_attempt_at > now() + interval '50 years'");
  });

  it("the worker process stops on SIGTERM: drains, sends a final heartbeat and exits 0", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server/worker.ts"], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`worker did not start: ${out}`)), 30_000);
      const check = () => { if (out.includes('"worker started"')) { clearTimeout(t); res(); } else setTimeout(check, 100); };
      check();
    });
    await new Promise((r) => setTimeout(r, 1500));                         // let it finish a tick and go idle
    const t0 = Date.now();
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((res) => child.on("exit", (c) => res(c)));
    expect(code, out).toBe(0);
    expect(Date.now() - t0).toBeLessThan(10_000);                           // idle wait is interrupted, not slept out
    expect(out).toContain('"worker stopping"');
    expect(out).toContain('"signal":"SIGTERM"');
    expect(out).toContain('"worker stopped"');
    const id = /"worker":"(worker\.[^"]+)"/.exec(out)?.[1];
    const hb = await svc<{ age: number }>("select extract(epoch from now() - last_beat_at)::int age from app_private.worker_heartbeats where worker_id = $1", [id]);
    expect(hb[0]?.age ?? 999).toBeLessThan(15);
  }, 60_000);
});

describe("B50 pruning from the worker tick", () => {
  const admin2 = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  afterAll(async () => { await admin2.end(); });
  it("an evaluating tick prunes finished operational rows and reports counts", async () => {
    await admin2.query("insert into app_private.outbox (topic, payload, status, processed_at) select 'test.prune.tick', '{}', 'done', now() - interval '30 days' from generate_series(1, 3)");
    const { tick } = await import("@/server/worker");
    const r = await tick("worker.test-prune", { evaluate: true });
    expect(r.pruned?.outbox_done).toBeGreaterThanOrEqual(3);
    expect((await admin2.query("select count(*)::int n from app_private.outbox where topic = 'test.prune.tick'")).rows[0].n).toBe(0);
  });
});
