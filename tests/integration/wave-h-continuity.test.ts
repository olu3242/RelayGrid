import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { tick } from "@/server/worker";
import { as, ORG, svc, U, uniq } from "./_flows";

/**
 * B83 (WF24) simulated operator handover against the seeded disposable database. The "backup" is the seeded synthetic
 * dispatcher identity (ops@relaygrid.test); no real person is staffed and nothing here says otherwise. Everything goes
 * through the application's commands and the worker tick; the acknowledgement timeout and absence expiry use the same
 * continuity_sweep the tick runs, with a controlled clock (the real windows are 60 minutes and hours to days).
 * Fixture prerequisite: the synthetic dispatcher's MFA enrolment event (identity provider's job).
 * Evidence: docs/execution/evidence/continuity-handover.json.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const evidence: Record<string, unknown> = {};
const PAYLOAD = (ref: string) => JSON.stringify({ pickup_address: "1100 S Alamo St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936,
  dropoff_address: "6000 Broadway, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.4760, dropoff_lng: -98.4651,
  recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0142", package_count: 1, weight_grams: 2500, merchant_reference: ref });
const book = (ref: string) => as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG.alamo, PAYLOAD(ref), `idem-${ref}`]));
const handover = async (id: string) => (await sql<{ status: string; intake_restricted: boolean }>("select status, intake_restricted from public.continuity_handovers where id = $1", [id]))[0]!;
const wf24 = async (id: string) => (await sql<{ status: string; outcome: string | null; steps: string[] }>(
  `select i.status, i.outcome, array(select r.step_key from public.workflow_step_runs r where r.instance_id = i.id order by r.id) steps
     from public.workflow_instances i where i.definition_code = 'WF24' and i.aggregate_id = $1`, [id]))[0];
const continuityItem = async (id: string) => (await sql<{ status: string; severity: string }>(
  "select status, severity from public.interventions where source = 'continuity' and entity_kind = 'handover' and entity_id = $1 order by opened_at desc limit 1", [id]))[0];
const CHECKLIST = ["read_briefing", "review_pending_work", "confirm_hard_stops", "confirm_escalation"];

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/continuity-handover.json", JSON.stringify({
    generated_by: "tests/integration/wave-h-continuity.test.ts", environment: "local disposable database (VERIFIED_LOCAL at most)",
    staffing: "NOT STAFFED: the backup in this simulation is a seeded synthetic identity; R10 needs a drill with a real person",
    results: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B83 business continuity (WF24)", () => {
  it("unstaffed absence: intake pauses at once, a critical item opens on the worker tick, and the founder restores", async () => {
    const h = (await as(U.hq)((q) => q<{ id: string }>("select public.declare_founder_unavailable(now() + interval '1 day', 'unplanned absence (synthetic)')::text id")))[0]!.id;
    expect(await handover(h)).toMatchObject({ status: "unstaffed", intake_restricted: true });
    await expect(book(uniq("B83-UNSTAFFED"))).rejects.toThrow(/new orders are paused/);
    await tick("b83-int-1", { evaluate: true });
    expect(await continuityItem(h)).toMatchObject({ status: "open", severity: "critical" });
    const summary = (await as(U.hq)((q) => q<{ s: Record<string, unknown> }>("select public.restore_founder_operations($1, 'back (synthetic)') s", [h])))[0]!.s;
    expect((await book(uniq("B83-REOPENED")))[0]!.id).toBeTruthy();
    await tick("b83-int-2", { evaluate: true });
    expect((await continuityItem(h))?.status).toBe("resolved");
    evidence.unstaffed = { handover: h, refused_intake: true, intervention: "critical, auto-resolved after restore", workflow: await wf24(h), summary_status: summary.final_status };
  });

  it("drill: designate the synthetic dispatcher, hand over, work the queue within hard stops, restore and record the drill", async () => {
    await withService(null, (q) => q("select public.record_identity_event($1, 'mfa_enrolled', 'local', 'aal2')", [U.ops]));
    const d = (await as(U.hq)((q) => q<{ id: string }>("select public.designate_backup_operator($1, array['intervention_queue','support_replies','intake_control'], now() + interval '30 days', 'drill designation (synthetic)')::text id", [U.ops])))[0]!.id;
    // pending work the backup can act on: an urgent support request past its deadline
    await sql(`update app_private.settings set value = '{"normal":1440,"urgent":0}' where key = 'support_sla_minutes'`);
    const sr = (await as(U.customer)((q) => q<{ id: string }>("select public.open_support_request(null, 'damage_or_loss', 'The vase arrived cracked (synthetic).')::text id")))[0]!.id;
    await sql(`update app_private.settings set value = '{"normal":1440,"urgent":120}' where key = 'support_sla_minutes'`);
    await tick("b83-int-3", { evaluate: true });

    const h = (await as(U.hq)((q) => q<{ id: string }>("select public.declare_founder_unavailable(now() + interval '2 days', 'handover drill (synthetic)', true)::text id")))[0]!.id;
    expect(await handover(h)).toMatchObject({ status: "awaiting_acknowledgement", intake_restricted: false });
    const told = await sql<{ channel: string; status: string }>("select channel, status from public.notifications where dedupe_key = $1", [`continuity:${h}:request`]);
    expect(told).toEqual([{ channel: "in_app", status: "captured" }]);
    await expect(as(U.ops)((q) => q("select public.acknowledge_handover($1)", [h]))).rejects.toThrow(/every checklist item/);
    for (const item of CHECKLIST) await as(U.ops)((q) => q("select public.complete_handover_item($1, $2, 'drill')", [h, item]));
    const ack = (await as(U.ops)((q) => q<{ r: { interventions_assigned: number; responsibilities: string[] } }>("select public.acknowledge_handover($1) r", [h])))[0]!.r;
    expect(ack.interventions_assigned).toBeGreaterThanOrEqual(1);
    const mine = await sql<{ source: string }>("select source from public.interventions where status <> 'resolved' and assigned_to = $1", [U.ops]);
    expect(mine.map((m) => m.source)).toContain("support");
    expect(mine.map((m) => m.source)).not.toContain("payout");
    // within scope: answer the customer; outside scope (hard stops) the database refuses
    await as(U.ops)((q) => q("select public.respond_support_request($1, 'A replacement is booked for today (synthetic).')", [sr]));
    await expect(as(U.ops)((q) => q("select public.designate_backup_operator($1, array['intervention_queue'], now() + interval '1 day', 'self escalation')", [U.fin]))).rejects.toThrow(/platform owner only/);
    await expect(as(U.ops)((q) => q("select public.restore_founder_operations($1, 'backup ends it')", [h]))).rejects.toThrow(/platform owner only/);
    await as(U.ops)((q) => q("select public.set_intake_paused(true, 'weather pause (synthetic)')"));
    await expect(book(uniq("B83-PAUSED"))).rejects.toThrow(/new orders are paused/);
    await as(U.ops)((q) => q("select public.set_intake_paused(false, 'weather cleared (synthetic)')"));
    await tick("b83-int-4", { evaluate: true });
    const summary = (await as(U.hq)((q) => q<{ s: { backup_actions: number; final_status: string } }>("select public.restore_founder_operations($1, 'drill complete (synthetic)') s", [h])))[0]!.s;
    expect(summary.backup_actions).toBe(4);   // acknowledgement, support reply, intake paused, intake reopened
    expect((await sql<{ n: number }>("select count(*)::int n from public.continuity_delegations where handover_id = $1 and ended_at is null", [h]))[0]!.n).toBe(0);
    expect((await sql<{ n: number }>("select count(*)::int n from public.interventions where status <> 'resolved' and assigned_to = $1", [U.ops]))[0]!.n).toBe(0);
    await expect(as(U.ops)((q) => q("select public.set_intake_paused(true, 'after the drill')"))).rejects.toThrow(/delegated backup only/);
    const drilled = (await sql<{ d: Date | null }>("select last_drill_at d from public.backup_operator_designations where id = $1", [d]))[0]!.d;
    expect(drilled).not.toBeNull();
    const flow = await wf24(h);
    expect(flow).toMatchObject({ status: "completed", outcome: "restored" });
    expect(flow!.steps).toEqual(expect.arrayContaining(["founder_unavailable", "backup_notification", "pending_review", "handover", "restored"]));
    evidence.drill = { designation: d, handover: h, interventions_assigned: ack.interventions_assigned, responsibilities: ack.responsibilities,
      refused: ["designate_backup_operator", "restore_founder_operations", "set_intake_paused after restore"], backup_actions: summary.backup_actions, workflow: flow, last_drill_at: drilled };
  });

  it("no acknowledgement in time: the timer restricts intake; at the window's end delegations expire; restoration is explicit", async () => {
    const h = (await as(U.hq)((q) => q<{ id: string }>("select public.declare_founder_unavailable(now() + interval '3 hours', 'unplanned absence (synthetic)')::text id")))[0]!.id;
    await tick("b83-int-5");                                                        // real clock: deadline not reached, nothing changes
    expect((await handover(h)).status).toBe("awaiting_acknowledgement");
    await svc("select public.continuity_sweep(now() + interval '61 minutes')");      // controlled clock, same timer
    expect(await handover(h)).toMatchObject({ status: "unstaffed", intake_restricted: true });
    await expect(as(U.ops)((q) => q("select public.complete_handover_item($1, 'read_briefing')", [h]))).rejects.toThrow(/not awaiting/);
    await expect(book(uniq("B83-TIMEOUT"))).rejects.toThrow(/new orders are paused/);
    await svc("select public.continuity_sweep(now() + interval '4 hours')");
    expect((await handover(h)).status).toBe("expired");
    await expect(book(uniq("B83-EXPIRED"))).rejects.toThrow(/new orders are paused/);   // expiry never reopens intake by itself
    await as(U.hq)((q) => q("select public.restore_founder_operations($1, 'returned (synthetic)')", [h]));
    expect((await book(uniq("B83-BACK")))[0]!.id).toBeTruthy();
    evidence.timeout = { handover: h, sequence: ["awaiting_acknowledgement", "unstaffed (ack timeout)", "expired", "restored"], workflow: await wf24(h) };
  });
});
