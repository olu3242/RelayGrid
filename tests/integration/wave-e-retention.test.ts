import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { quoteDraftOrder } from "@/server/services/operations";
import { LocalFsStore, type EvidenceStore } from "@/server/adapters/storage";
import { runRetention, storeEvidence } from "@/server/services/evidence";

/**
 * B36 (L15) evidence retention sweep against the seeded database. The database decides before any byte is deleted:
 * held evidence survives, a failed delete leaves the record active (retried next day), the switch is off by default,
 * a dry run deletes nothing and one real sweep runs per day. Synthetic orders and a temporary local store only.
 * The R24 PASS recorded here is a test fixture in the disposable integration database, not readiness evidence.
 */
const U = { ops: "00000000-0000-0000-0000-0000000000f2", hq: "00000000-0000-0000-0000-0000000000f1", alamo: "00000000-0000-0000-0000-0000000000a2" };
const ALAMO = "10000000-0000-0000-0000-00000000000a";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const tx = <T>(fn: (q: Q) => Promise<T>) => withService(null, fn);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
const AS_OF = 400;                                                            // past the 365-day retention

const ctx: { dir?: string; keys: Record<"purge" | "hold" | "flaky", string>; ids: Record<string, string> } = { keys: {} as never, ids: {} };
const exists = async (key: string) => stat(path.join(ctx.dir!, key)).then(() => true, () => false);
const statusOf = async (key: string) => (await tx((q) => q<{ status: string }>("select status from public.evidence_objects where storage_path = $1", [key])))[0]!.status;

async function closedOrderWithEvidence(ref: string, store: EvidenceStore) {
  const payload = { pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78205", pickup_lat: 29.4241, pickup_lng: -98.4936,
    dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: 29.4650, dropoff_lng: -98.4600,
    recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 2000, merchant_reference: ref };
  const id = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload), `idem-${ref}`])))[0]!.id;
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  const s = await as(U.ops)((q) => storeEvidence(q, store, { orderId: id, kind: "pickup_photo", bytes: PNG, contentType: "image/png" }));
  await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'B36 retention fixture')", [id]));
  return { order: id, key: s.key };
}

afterAll(async () => {
  await as(U.hq)((q) => q("select public.set_evidence_retention_sweep(false, 'B36 integration test finished; purge off again')")).catch(() => {});
  if (ctx.dir) await rm(ctx.dir, { recursive: true, force: true });
  await closePool();
});

describe("B36 evidence retention sweep", () => {
  it("setup: three closed-out orders with evidence; one is placed on legal hold", async () => {
    ctx.dir = await mkdtemp(path.join(tmpdir(), "rg-retention-"));
    const store = new LocalFsStore(ctx.dir);
    for (const k of ["purge", "hold", "flaky"] as const) {
      const r = await closedOrderWithEvidence(`B36-${k.toUpperCase()}`, store);
      ctx.keys[k] = r.key;
    }
    const id = (await tx((q) => q<{ id: string }>("select id::text from public.evidence_objects where storage_path = $1", [ctx.keys.hold])))[0]!.id;
    await as(U.hq)((q) => q("select public.set_evidence_legal_hold($1, true, 'synthetic insurance claim under review')", [id]));
    for (const k of Object.values(ctx.keys)) expect(await exists(k)).toBe(true);
  });

  it("with the switch off (default) no real sweep runs and nothing is deleted", async () => {
    const r = await runRetention(tx, new LocalFsStore(ctx.dir!), { asOf: day(AS_OF), workerId: "worker.b36" });
    expect(r.runId).toBeNull();
    for (const k of Object.values(ctx.keys)) { expect(await exists(k)).toBe(true); expect(await statusOf(k)).toBe("active"); }
  });

  it("a dry run lists expired, unheld evidence and deletes nothing", async () => {
    const r = await runRetention(tx, new LocalFsStore(ctx.dir!), { asOf: day(AS_OF), workerId: "worker.b36", dryRun: true });
    expect(r.runId).not.toBeNull();
    expect(r.purged).toEqual([]);
    expect(r.candidates).toBeGreaterThanOrEqual(2);
    for (const k of Object.values(ctx.keys)) expect(await exists(k)).toBe(true);
  });

  it("enabled: purges after the database agrees; held evidence survives; a failed delete leaves the record active", async () => {
    await as(U.hq)(async (q) => {
      await q("select public.record_readiness_evidence('R24', 'PASS', 'test fixture: retention policy recorded for this disposable database', 'fixture', 'production', 'abcdef1', 'integration test', null, null)");
      await q("select public.set_evidence_retention_sweep(true, 'B36 integration test enables the purge')");
    });
    const local = new LocalFsStore(ctx.dir!);
    const flaky: EvidenceStore = { backend: "local", put: local.put.bind(local), get: local.get.bind(local), list: local.list.bind(local),
      delete: async (key) => { if (key === ctx.keys.flaky) throw new Error("storage timeout (simulated)"); await local.delete(key); } };
    const r = await runRetention(tx, flaky, { asOf: day(AS_OF), workerId: "worker.b36" });
    expect(r.runId).not.toBeNull();
    expect(r.purged).toContain(ctx.keys.purge);
    expect(r.failures.map((f) => f.path)).toEqual([ctx.keys.flaky]);
    expect(await exists(ctx.keys.purge)).toBe(false);
    expect(await statusOf(ctx.keys.purge)).toBe("purged");
    expect(await exists(ctx.keys.flaky)).toBe(true);
    expect(await statusOf(ctx.keys.flaky)).toBe("active");                     // rolled back: retried next run
    expect(await exists(ctx.keys.hold)).toBe(true);
    expect(await statusOf(ctx.keys.hold)).toBe("active");
    const [run] = await tx((q) => q<{ failed: number; purged: number }>("select failed, purged from public.evidence_retention_runs where id = $1", [r.runId]));
    expect(run).toMatchObject({ failed: 1 });
    expect(run!.purged).toBe(r.purged.length);
    // the evidence.purge_failed outbox event is asserted in SQL (99_b36_retention); the outbox is not readable by service_role
  });

  it("the same day is never swept twice; the next day retries the failed delete", async () => {
    const again = await runRetention(tx, new LocalFsStore(ctx.dir!), { asOf: day(AS_OF), workerId: "worker.other" });
    expect(again.runId).toBeNull();
    expect(await exists(ctx.keys.flaky)).toBe(true);
    const next = await runRetention(tx, new LocalFsStore(ctx.dir!), { asOf: day(AS_OF + 1), workerId: "worker.other" });
    expect(next.purged).toContain(ctx.keys.flaky);
    expect(await exists(ctx.keys.flaky)).toBe(false);
    expect(await statusOf(ctx.keys.hold)).toBe("active");
    expect(await exists(ctx.keys.hold)).toBe(true);
  });

  it("every purge is in the access log, and purged evidence is never served", async () => {
    const log = await tx((q) => q<{ action: string }>(
      "select l.action from public.evidence_access_log l join public.evidence_objects o on o.id = l.object_id where o.storage_path = $1 order by l.id", [ctx.keys.purge]));
    expect(log.map((l) => l.action)).toEqual(["upload", "purge"]);
    await expect(as(U.alamo)((q) => q("select public.authorize_evidence_access($1)", [ctx.keys.purge]))).rejects.toThrow(/purged/);
  });
});
