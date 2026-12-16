import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import pg from "pg";
import { closePool, withService, type Q } from "@/server/db";
import { LocalFsStore, type EvidenceStore } from "@/server/adapters/storage";
import { LocalIdentityAdmin, type IdentityAdmin } from "@/server/adapters/identity-admin";
import { storeEvidence } from "@/server/services/evidence";
import { processErasureTasks } from "@/server/services/erasure";
import { as, svc, U, uniq } from "./_flows";

/**
 * B81 (L20) erasure lifecycle against the seeded disposable database, with synthetic people and a temporary local evidence
 * store only. Every step goes through the application path: a synthetic customer books, ops stores real evidence bytes,
 * the customer asks for erasure, a platform owner approves it (decide_erasure), and the worker's erasure step
 * (processErasureTasks, invoked as the worker tick does, with a controlled clock) deletes the local identity and the
 * evidence bytes, respecting holds, rolling back failed deletes and dead-lettering into a privacy intervention.
 * The hosted identity provider and storage bucket are NOT exercised (BLK-001).
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });   // identity-provider prerequisites only
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const tx = <T>(fn: (q: Q) => Promise<T>) => withService(null, fn);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const at = (days: number, hours = 0) => new Date(Date.now() + days * 86_400_000 + hours * 3_600_000);
const ctx: { dir?: string; person?: string; second?: string; order?: string; keys: string[]; ev: string[]; request?: string; evidence: Record<string, unknown> } = { keys: [], ev: [], evidence: {} };
const exists = (key: string) => stat(path.join(ctx.dir!, key)).then(() => true, () => false);
const tasks = (person: string) => svc<{ id: string; kind: string; target_id: string; status: string; hold_reason: string | null; attempts: number; outcome: string | null }>(
  "select id::text, kind, target_id, status, hold_reason, attempts, outcome from public.erasure_tasks where user_id = $1 order by id", [person]);
const failingStore = (inner: EvidenceStore): EvidenceStore => ({ backend: inner.backend, put: inner.put.bind(inner), get: inner.get.bind(inner), list: inner.list.bind(inner),
  delete: async () => { throw new Error("storage delete failed (503)"); } });
const failingAdmin: IdentityAdmin = { id: "local", deleteUser: async () => { throw new Error("identity provider unreachable (TimeoutError)"); } };

async function syntheticPerson(label: string) {
  const id = randomUUID();
  await sql("insert into auth.users (id, email) values ($1, $2)", [id, `${uniq(label)}@example.test`.toLowerCase()]);
  return id;
}

afterAll(async () => {
  await sql("update app_private.settings set value = '5' where key = 'erasure_max_attempts'").catch(() => {});
  await admin.end();
  if (ctx.dir) await rm(ctx.dir, { recursive: true, force: true });
  await closePool();
});

describe("B81 erasure lifecycle (L20)", () => {
  it("setup: a synthetic customer with a finished order and two stored evidence files asks for erasure; a platform owner approves", async () => {
    ctx.dir = await mkdtemp(path.join(tmpdir(), "rg-erasure-"));
    const store = new LocalFsStore(ctx.dir);
    ctx.person = await syntheticPerson("erase-b81");
    const ref = uniq("B81");
    const body = { pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936,
      dropoff_address: `${ref} home, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: 29.4760, dropoff_lng: -98.4651,
      recipient_name: "Synthetic Person", recipient_phone: "+1 210 555 0111", package_count: 1, weight_grams: 1500, merchant_reference: ref, service_category: "flowers" };
    ctx.order = (await as(ctx.person)((q) => q<{ id: string }>("select public.create_customer_order($1, $2)::text id", [JSON.stringify(body), `idem-${ref}`])))[0]!.id;
    for (const kind of ["pickup_photo", "dropoff_photo"]) {
      const s = await as(U.ops)((q) => storeEvidence(q, store, { orderId: ctx.order!, kind, bytes: PNG, contentType: "image/png" }));
      ctx.keys.push(s.key); ctx.ev.push(s.id);
      expect(await exists(s.key)).toBe(true);
    }
    await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'B81 erasure fixture')", [ctx.order]));
    ctx.request = (await as(ctx.person)((q) => q<{ id: string }>("select public.request_erasure('closing my account')::text id")))[0]!.id;
    const [d] = await as(U.hq)((q) => q<{ d: Record<string, unknown> }>("select public.decide_erasure($1, true, 'identity confirmed by reply email') d", [ctx.request]));
    expect(d!.d.profile).toBe("pseudonymized");
    const [r] = await svc<{ result: Record<string, unknown> }>("select result from public.privacy_requests where id = $1", [ctx.request]);
    expect(r!.result.lifecycle).toBe("erasure_tasks");
    expect(r!.result.evidence_objects).toEqual({ scheduled: 2, held: 2 });
    const t = await tasks(ctx.person);
    expect(t.map((x) => [x.kind, x.status])).toEqual([["auth_account", "pending"], ["evidence_object", "held"], ["evidence_object", "held"]]);
    expect(t[1]!.hold_reason).toMatch(/^retention window until /);
  });

  it("the worker step deletes the local identity now and leaves held evidence bytes untouched", async () => {
    const r = await processErasureTasks(tx, new LocalFsStore(ctx.dir!), new LocalIdentityAdmin(), { now: new Date() });
    expect(r).toMatchObject({ claimed: 1, completed: 1, held: 0, failed: [] });
    const [u] = await sql<{ email: string }>("select email from auth.users where id = $1", [ctx.person]);
    expect(u!.email).toMatch(/^erased-[0-9a-f]{8}@erased\.invalid$/);
    expect((await tasks(ctx.person!))[0]).toMatchObject({ status: "completed", outcome: "local: local identity scrubbed" });
    for (const k of ctx.keys) expect(await exists(k)).toBe(true);
    expect((await processErasureTasks(tx, new LocalFsStore(ctx.dir!), new LocalIdentityAdmin(), { now: new Date() })).claimed).toBe(0);
  });

  it("after the retention window one object is purged; one placed under legal hold after approval keeps its bytes", async () => {
    await as(U.hq)((q) => q("select public.set_evidence_legal_hold($1, true, 'synthetic insurance claim filed after approval')", [ctx.ev[1]]));
    const r = await processErasureTasks(tx, new LocalFsStore(ctx.dir!), new LocalIdentityAdmin(), { now: at(400) });
    expect(r).toMatchObject({ claimed: 1, completed: 1, failed: [] });
    expect(await exists(ctx.keys[0]!)).toBe(false);
    expect(await exists(ctx.keys[1]!)).toBe(true);
    const ev = await svc<{ id: string; status: string }>("select id::text, status from public.evidence_objects where id = any($1::uuid[]) order by storage_path = $2 desc", [ctx.ev, ctx.keys[0]]);
    expect(ev.map((e) => e.status)).toEqual(["purged", "active"]);
    const t = await tasks(ctx.person!);
    expect(t.find((x) => x.target_id === ctx.ev[1])).toMatchObject({ status: "held", hold_reason: "legal hold: synthetic insurance claim filed after approval" });
    ctx.evidence.purge_log = (await svc<{ action: string }>("select action from public.evidence_access_log where object_id = $1 order by id", [ctx.ev[0]])).map((x) => x.action);
    expect(ctx.evidence.purge_log).toContain("purge");
  });

  it("a failed byte delete rolls the purge back (record active, bytes kept) and retries with backoff until it succeeds", async () => {
    await as(U.hq)((q) => q("select public.set_evidence_legal_hold($1, false, 'claim closed; hold released')", [ctx.ev[1]]));
    const real = new LocalFsStore(ctx.dir!);
    const bad = await processErasureTasks(tx, failingStore(real), new LocalIdentityAdmin(), { now: at(401, 2) });
    expect(bad.failed).toEqual([expect.objectContaining({ status: "retrying", error: "storage delete failed (503)" })]);
    expect(await exists(ctx.keys[1]!)).toBe(true);
    expect((await svc<{ status: string }>("select status from public.evidence_objects where id = $1", [ctx.ev[1]]))[0]!.status).toBe("active");
    expect((await processErasureTasks(tx, real, new LocalIdentityAdmin(), { now: at(401, 2) })).claimed).toBe(0);   // backoff
    const good = await processErasureTasks(tx, real, new LocalIdentityAdmin(), { now: at(401, 3) });
    expect(good).toMatchObject({ claimed: 1, completed: 1, failed: [] });
    expect(await exists(ctx.keys[1]!)).toBe(false);
    expect((await tasks(ctx.person!)).every((x) => x.status === "completed")).toBe(true);
  });

  it("an identity deletion that keeps failing dead-letters into a privacy intervention; a human retry finishes it", async () => {
    await sql("update app_private.settings set value = '2' where key = 'erasure_max_attempts'");   // test-only limit, restored after
    ctx.second = await syntheticPerson("erase-b81-fail");
    const req = (await as(ctx.second)((q) => q<{ id: string }>("select public.request_erasure(null)::text id")))[0]!.id;
    await as(U.hq)((q) => q("select public.decide_erasure($1, true, 'identity confirmed by reply email')", [req]));
    const store = new LocalFsStore(ctx.dir!);
    expect((await processErasureTasks(tx, store, failingAdmin, { now: at(500) })).failed[0]!.status).toBe("retrying");
    expect((await processErasureTasks(tx, store, failingAdmin, { now: at(500, 1) })).failed[0]!.status).toBe("dead");
    await svc("select public.refresh_interventions()");
    const [iv] = await svc<{ id: string; status: string; recovery_action: string }>(
      "select id::text, status, recovery_action from public.interventions where source = 'privacy' and entity_id = (select id::text from public.erasure_tasks where user_id = $1)", [ctx.second]);
    expect(iv).toMatchObject({ status: "open", recovery_action: "retry_erasure_task" });
    expect((await processErasureTasks(tx, store, new LocalIdentityAdmin(), { now: at(500, 5) })).claimed).toBe(0);   // dead stays dead
    const id = (await tasks(ctx.second))[0]!.id;
    await as(U.hq)((q) => q("select public.retry_erasure_task($1, 'identity provider recovered; retrying deletion')", [id]));
    expect((await processErasureTasks(tx, store, new LocalIdentityAdmin(), { now: at(500, 6) })).completed).toBe(1);
    await svc("select public.refresh_interventions()");
    const [after] = await svc<{ status: string }>("select status from public.interventions where id = $1", [iv!.id]);
    expect(after!.status).not.toBe("open");
    const audit = await svc<{ action: string }>("select action from public.audit_events where action like 'privacy.%' and entity_id in ($1, $2, $3) order by id", [req, id, ctx.request]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["privacy.erasure_completed", "privacy.erasure_task_retried", "privacy.identity_erased"]));

    mkdirSync("docs/execution/evidence", { recursive: true });
    writeFileSync("docs/execution/evidence/erasure-lifecycle.json", JSON.stringify({
      generated_by: "tests/integration/wave-h-erasure.test.ts", scope: "LOCAL (disposable database, synthetic people, temporary local evidence store)",
      hosted: "NOT_TESTED (BLK-001): provider soft delete is covered only by a recorded-contract unit test",
      verified: ["approval plans identity + per-evidence tasks", "retention-window and legal holds keep bytes", "hold released -> purge resumes",
        "failed byte delete rolls back the purge decision", "backoff, dead letter, privacy intervention, audited human retry", "local identity scrubbed"],
      evidence_access_log: ctx.evidence.purge_log,
    }, null, 2) + "\n");
  });
});
