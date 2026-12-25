import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { as, deliverOne, svc, U } from "./_flows";

/**
 * B77 through real entry points. L23: the worker tick (not a direct call) closes the America/Chicago business day; two
 * workers racing close each day once. L33: a delivery recorded with its proof ends WF10 at the durable settlement-eligible
 * event before finance settles; settlement stays a finance action and overdue monitoring follows the finance cadence.
 * Fixtures set configuration only (the scheduler switch and cadence settings), never downstream records.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const setting = (key: string, value: unknown) => admin.query("update app_private.settings set value = $2::jsonb where key = $1", [key, JSON.stringify(value)]);
const SCHEDULE = { enabled: true, timezone: "America/Chicago", local_time: "00:00", catch_up_days: 2, max_attempts: 5 };
const CADENCE = { timezone: "America/Chicago", passes: ["12:00", "18:00"], grace_minutes: 120 };
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };
const chicagoToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());

afterAll(async () => {
  await setting("day_close_schedule", { ...SCHEDULE, enabled: false, local_time: "21:00", catch_up_days: 7 });
  await setting("finance_settlement_cadence", CADENCE);
  await admin.end(); await closePool();
});

describe("B77 L23: scheduled WF20 operating-day close", () => {
  it("disabled (local demo default): the tick closes nothing", async () => {
    const before = (await admin.query("select count(*)::int n from public.operating_day_closes")).rows[0].n;
    const r = await tick("itest-b77");
    expect(r.dayClose).toEqual({ enabled: false });
    expect((await admin.query("select count(*)::int n from public.operating_day_closes")).rows[0].n).toBe(before);
  });

  it("enabled: two workers racing close today exactly once, labelled scheduled; the next tick is a no-op", async () => {
    await setting("day_close_schedule", SCHEDULE); // close time 00:00 local, so today is due whenever this runs
    const today = chicagoToday();
    const [a, b] = await Promise.all([tick("itest-b77-a"), tick("itest-b77-b")]);
    const closed = [...(a.dayClose?.closed ?? []), ...(b.dayClose?.closed ?? [])];
    expect(closed.filter((d) => d === today)).toHaveLength(1);
    const rows = (await admin.query<{ source: string }>("select source from public.operating_day_closes where day = $1", [today])).rows;
    expect(rows).toEqual([{ source: "scheduled" }]);
    expect((await admin.query("select 1 from app_private.outbox where topic = 'operations.day_closed' and aggregate_id = $1", [today])).rowCount).toBe(1);
    expect((await tick("itest-b77-c")).dayClose?.closed ?? []).toEqual([]);
    await drain();
    const [wf] = (await admin.query<{ status: string; outcome: string }>(
      "select status, outcome from public.workflow_instances where definition_code = 'WF20' and aggregate_id = $1", [today])).rows;
    expect(wf).toMatchObject({ status: "completed", outcome: "briefed" });
    const steps = (await admin.query<{ k: string }>(`select r.step_key k from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id
      where i.definition_code = 'WF20' and i.aggregate_id = $1`, [today])).rows.map((x) => x.k);
    expect(steps).toEqual(expect.arrayContaining(["close", "capacity_release", "briefing"]));
  });
});

describe("B77 L33: delivery completion is separate from settlement", () => {
  let order = "";
  it("a delivery with proof ends WF10 at the settlement-eligible event while the order still awaits finance", async () => {
    order = (await deliverOne()).id;
    await drain();
    const [o] = await svc<{ status: string }>("select status from public.delivery_orders where id = $1", [order]);
    expect(o!.status).toBe("delivered");                                           // not settled: no automatic settlement
    const [ev] = (await admin.query<{ payload: { proof: string[]; settlement_due_at: string } }>(
      "select payload from app_private.outbox where topic = 'delivery.settlement_eligible' and aggregate_id = $1", [order])).rows;
    expect(ev!.payload.proof).toContain("delivery_photo");
    expect(new Date(ev!.payload.settlement_due_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const [wf] = (await admin.query<{ status: string; outcome: string; v: number }>(
      "select status, outcome, definition_version v from public.workflow_instances where definition_code = 'WF10' and aggregate_id = $1", [order])).rows;
    expect(wf).toMatchObject({ status: "completed", outcome: "eligible", v: 2 });
    await withService(null, (q) => q("select public.refresh_interventions()"));
    const noisy = (await admin.query(`select 1 from public.interventions where status <> 'resolved' and
      ((source = 'workflow' and detail->>'definition' = 'WF10') or (source = 'settlement' and entity_id = $1))`, [order])).rowCount;
    expect(noisy).toBe(0);                                                         // no premature 3-hour or settlement alert
  });

  it("past its finance pass + grace the unsettled delivery is a genuine overdue intervention; settling clears it", async () => {
    await setting("finance_settlement_cadence", { ...CADENCE, grace_minutes: -2880 }); // configuration: pass + grace now in the past
    await withService(null, (q) => q("select public.refresh_interventions()"));
    const open = (await admin.query("select owner_role from public.interventions where source = 'settlement' and entity_id = $1 and status <> 'resolved'", [order])).rows;
    expect(open).toEqual([{ owner_role: "finance" }]);
    await as(U.fin)((q) => q("select public.settle_order($1)", [order]));          // the finance action itself; nothing paid
    await withService(null, (q) => q("select public.refresh_interventions()"));
    expect((await admin.query("select 1 from public.interventions where source = 'settlement' and entity_id = $1 and status <> 'resolved'", [order])).rowCount).toBe(0);
    await setting("finance_settlement_cadence", CADENCE);
  });
});
