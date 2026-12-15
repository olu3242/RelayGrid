import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withAnon } from "@/server/db";
import { processBatch } from "@/server/worker";
import { as, deliverOne, U } from "./_flows";

/**
 * B57/B65 — event subscriptions are verified from the real entry point through the outbox and the worker to the
 * downstream record: nothing calls a handler directly. Also the full outbox lifecycle for one event (created, claimed,
 * completed) is asserted on the event row itself, over the superuser connection (app_private is not service-readable).
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const outbox = async (topic: string, aggregate: string) => (await admin.query<{ id: string; status: string; attempts: number; last_error: string | null; processed_at: Date | null }>(
  "select id::text, status, attempts, last_error, processed_at from app_private.outbox where topic = $1 and aggregate_id = $2 order by id", [topic, aggregate])).rows;
const drain = async () => { for (let i = 0; i < 20; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };

afterAll(async () => { await admin.end(); await closePool(); });

describe("negative feedback reaches operations as an exception", () => {
  it("tracking-link feedback (rating 1) -> feedback.negative event -> worker -> one late_delivery exception, event done", async () => {
    const { id } = await deliverOne();
    const token = (await as(U.alamo)((q) => q<{ t: string }>("select public.create_tracking_link($1) t", [id])))[0]!.t;
    await withAnon((q) => q("select public.submit_delivery_feedback($1, 1, 'arrived late and damaged')", [token]));

    const created = await outbox("feedback.negative", id);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ status: "pending", attempts: 0 });

    await drain();
    const [done] = await outbox("feedback.negative", id);
    expect(done).toMatchObject({ status: "done", attempts: 1, last_error: null });
    expect(done!.processed_at).not.toBeNull();
    const ex = (await admin.query("select kind, status, severity from public.exceptions where order_id = $1", [id])).rows;
    expect(ex).toEqual([expect.objectContaining({ kind: "late_delivery", severity: "sev3" })]);

    // duplicate input: the same link cannot submit twice, and a replayed event opens no second exception
    await expect(withAnon((q) => q("select public.submit_delivery_feedback($1, 1, 'again')", [token]))).rejects.toThrow(/already submitted/);
    await admin.query("update app_private.outbox set status = 'pending', next_attempt_at = now() where topic = 'feedback.negative' and aggregate_id = $1", [id]);
    await drain();
    expect((await admin.query("select count(*)::int n from public.exceptions where order_id = $1 and kind = 'late_delivery'", [id])).rows[0].n).toBe(1);
  });
});
