import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withService, withUser } from "@/server/db";
import { readiness } from "@/server/services/health";
import { tick } from "@/server/worker";

// B33: readiness reflects the worker heartbeat and schema version; the worker tick reports and evaluates alerts.
afterAll(closePool);
const asSvc = <T,>(sql: string, p?: unknown[]) => withService(null, (q) => q<T>(sql, p));

describe("B33 readiness, heartbeat and alerts", () => {
  it("is not ready until a worker reports, then ready; alerts follow the condition", async () => {
    // fixture (owner connection): age any heartbeat left by other suites; API roles cannot touch app_private tables
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
    await c.query("update app_private.worker_heartbeats set last_beat_at = now() - interval '1 hour'"); await c.end();
    const before = await readiness((s, p) => asSvc(s, p), { envCheck: () => undefined });
    expect(before.ready).toBe(false);
    expect(before.checks.find((c) => c.name === "worker")).toMatchObject({ ok: false });
    expect(before.checks.find((c) => c.name === "schema")).toMatchObject({ ok: true });
    const r = await tick("worker.itest", { evaluate: true });
    expect(r.alerts!.active).not.toContain("worker_missing");
    expect(r.alerts!.active).not.toContain("worker_stale");
    const after = await readiness((s, p) => asSvc(s, p), { envCheck: () => undefined });
    expect(after.checks.find((c) => c.name === "worker")).toMatchObject({ ok: true });
    expect(after.checks.find((c) => c.name === "configuration")).toMatchObject({ ok: true });
  });
  it("a broken configuration makes the instance not ready (fails closed)", async () => {
    const r = await readiness((s, p) => asSvc(s, p), { envCheck: () => { throw new Error("Hosted authentication is not configured"); } });
    expect(r.ready).toBe(false);
    expect(r.checks[0]).toMatchObject({ name: "configuration", ok: false });
  });
  it("operational health is staff-only through the user path", async () => {
    await expect(withUser({ sub: "00000000-0000-0000-0000-0000000000a1" }, (q) => q("select public.ops_health()"))).rejects.toThrow(/platform operations only/);
    const [row] = await withUser({ sub: "00000000-0000-0000-0000-0000000000f2" }, (q) => q<{ h: { workers: unknown[] } }>("select public.ops_health() h"));
    expect(row!.h.workers.length).toBeGreaterThan(0);
  });
});
