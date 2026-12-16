import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { tick } from "@/server/worker";
import { SimulatedScreeningProvider } from "@/server/adapters/payments";
import { as, ORG, svc, U, uniq } from "./_flows";

/**
 * B82 merchant growth and customer automation against the seeded disposable database, through the application's entry
 * points: the CRM RPCs (L27 legacy evidence, lifecycle board), the merchant contract pause with the worker's recurring
 * timer, the worker's WF22 document-expiry sweep, and the customer support flow with the intervention refresh.
 * Fixtures set prerequisites only: identities in auth.users (the identity provider's job) and one SLA setting.
 * Every notification is captured; nothing leaves the platform. Evidence: docs/execution/evidence/merchant-growth.json.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const chicagoDay = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(d);   // YYYY-MM-DD
};
const wf22 = async (courier: string) => (await sql<{ status: string; outcome: string | null; steps: string[] }>(
  `select i.status, i.outcome, array(select r.step_key from public.workflow_step_runs r where r.instance_id = i.id order by r.id) steps
     from public.workflow_instances i where i.definition_code = 'WF22' and i.aggregate_id = $1 order by i.started_at desc limit 1`, [courier]))[0];
const evidence: Record<string, unknown> = {};
const ctx: { courier?: string; prospect?: string; schedule?: string; request?: string } = {};
const template = { pickup_address: "1100 S Alamo St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936,
  dropoff_address: "6000 Broadway, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.4760, dropoff_lng: -98.4651,
  recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0142", package_count: 1, weight_grams: 2500, service_category: "flowers" };

afterAll(async () => {
  await sql(`update app_private.settings set value = '{"normal":1440,"urgent":120}' where key = 'support_sla_minutes'`).catch(() => {});
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/merchant-growth.json", JSON.stringify({
    generated_by: "tests/integration/wave-h-growth.test.ts", environment: "local disposable database (VERIFIED_LOCAL at most)",
    note: "driven through RPCs and the worker tick; notifications captured only (no external delivery); legacy evidence is synthetic",
    results: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B82 merchant growth + customer automation", () => {
  it("L27: a merchant converted before the evidence gates gets audited legacy evidence and becomes activation-eligible", async () => {
    const email = `${uniq("legacy")}@example.test`.toLowerCase();
    await svc("select public.submit_merchant_interest($1)", [JSON.stringify({ business_name: "Legacy Bakery (synthetic)", contact_email: email,
      consent_to_contact: true, postal_code: "78215", est_daily_orders: 6, category: "bakery" })]);
    ctx.prospect = (await sql<{ id: string }>("select id::text from public.merchant_prospects where contact_email = $1", [email]))[0]!.id;
    await as(U.hq)((q) => q("select public.advance_prospect($1, 'won', 'converted before evidence gates', $2)", [ctx.prospect, ORG.pearl]));
    const before = (await svc<{ e: { missing: string[] } }>("select public.merchant_activation_eligibility($1) e", [ctx.prospect]))[0]!.e;
    expect(before.missing).toEqual(expect.arrayContaining(["price_accepted", "pilot_committed"]));
    // a dispatcher cannot enter legacy evidence; a platform owner with MFA can, each stage once and in order
    await expect(as(U.ops)((q) => q("select public.record_legacy_merchant_evidence($1, 'INTERVIEWED', $2)", [ctx.prospect,
      JSON.stringify({ occurred_on: "2026-06-01", source_document: "founder notebook p.12", notes: "walk-in interview about weekday cake runs" })]))).rejects.toThrow();
    await expect(as(U.hq)((q) => q("select public.record_legacy_merchant_evidence($1, 'PRICE_ACCEPTED', $2)", [ctx.prospect,
      JSON.stringify({ occurred_on: "2026-06-10", source_document: "email 2026-06-10", price_cents: 950, accepted_by: "Owner (synthetic)" })]))).rejects.toThrow(/first/);
    const stages: [string, object][] = [
      ["INTERVIEWED", { occurred_on: "2026-06-01", source_document: "founder notebook p.12", notes: "walk-in interview about weekday cake runs" }],
      ["INTERESTED", { occurred_on: "2026-06-03", source_document: "founder notebook p.13", stated_need: "two downtown drops a day" }],
      ["PRICE_ACCEPTED", { occurred_on: "2026-06-10", source_document: "email 2026-06-10", price_cents: 950, accepted_by: "Owner (synthetic)" }],
      ["PILOT_COMMITTED", { occurred_on: "2026-06-20", source_document: "signed pilot letter", signed_ref: "PL-0007", committed_by: "Owner (synthetic)" }],
    ];
    for (const [stage, ev] of stages) await as(U.hq)((q) => q("select public.record_legacy_merchant_evidence($1, $2, $3)", [ctx.prospect, stage, JSON.stringify(ev)]));
    const after = (await svc<{ e: { missing: string[] } }>("select public.merchant_activation_eligibility($1) e", [ctx.prospect]))[0]!.e;
    expect(after.missing).not.toEqual(expect.arrayContaining(["price_accepted"]));
    expect(after.missing).not.toContain("pilot_committed");
    const audits = (await sql<{ n: number }>("select count(*)::int n from public.audit_events where action = 'prospect.legacy_evidence' and entity_id = $1", [ctx.prospect]))[0]!.n;
    expect(audits).toBe(4);
    const board = (await as(U.ops)((q) => q<{ steps: { step: string; status: string; legacy?: boolean }[]; next_step: string | null }>(
      "select steps, next_step from public.merchant_lifecycle_board() where prospect_id = $1", [ctx.prospect])))[0]!;
    expect(board.steps.map((s) => s.step)).toEqual(["interest", "qualification", "pricing", "commitment", "onboarding", "first_delivery", "recurring", "statement", "retention"]);
    expect(board.steps.find((s) => s.step === "commitment")).toMatchObject({ status: "done", legacy: true });
    evidence.L27 = { prospect: ctx.prospect, missing_before: before.missing, missing_after: after.missing, audits, lifecycle: board.steps.map((s) => `${s.step}:${s.status}${s.legacy ? "*" : ""}`),
      next_step: board.next_step, entry: "submit_merchant_interest → advance_prospect(won) → record_legacy_merchant_evidence ×4 → merchant_lifecycle_board" };
  });

  it("contract pause: the worker's recurring timer skips paused dates, records why, and never duplicates", async () => {
    const tomorrow = chicagoDay(1);
    ctx.schedule = (await as(U.alamoOwner)((q) => q<{ id: string }>(
      "select public.upsert_recurring_schedule(null, $1, 'B82 integration daily run', $2, array[0,1,2,3,4,5,6], '09:00', '11:00', $3, null, true)::text id",
      [ORG.alamo, JSON.stringify(template), tomorrow])))[0]!.id;
    const pause = (await as(U.alamoOwner)((q) => q<{ id: string }>("select public.pause_merchant_contract($1, $2, $3, 'contract renegotiation (synthetic)')::text id",
      [ORG.alamo, chicagoDay(0), chicagoDay(3)])))[0]!.id;
    await tick("b82-int-1"); await tick("b82-int-2");
    const log = await sql<{ on_date: string; outcome: string; detail: string | null; order_id: string | null }>(
      "select on_date::text, outcome, detail, order_id::text from public.recurring_generation_log where schedule_id = $1 order by on_date", [ctx.schedule]);
    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log[0]).toMatchObject({ on_date: tomorrow, outcome: "skipped_contract_paused", detail: "contract renegotiation (synthetic)", order_id: null });
    expect(new Set(log.map((l) => l.on_date)).size).toBe(log.length);
    await as(U.alamoOwner)((q) => q("select public.end_merchant_contract_pause($1)", [pause]));
    const audits = (await sql<{ a: string }>("select action a from public.audit_events where entity_id = $1 order by id", [pause])).map((r) => r.a);
    expect(audits).toEqual(["merchant_contract.paused", "merchant_contract.resumed"]);
    evidence.contract_pause = { schedule: ctx.schedule, log, audits, entry: "pause_merchant_contract → worker tick (generate_due_recurring_orders) ×2 → end_merchant_contract_pause" };
  });

  it("WF22: worker tick captures the reminder; the sweep restricts at expiry; a verified renewal reinstates", async () => {
    const user = randomUUID(), email = `${uniq("courier-b82")}@couriers.test`.toLowerCase();
    await sql("insert into auth.users (id, email) values ($1, $2)", [user, email]);   // identity provider (prerequisite)
    await sql("update public.profiles set display_name = 'Dora (synthetic)', phone = '+1 210 555 0182' where id = $1", [user]);
    const token = (await as(U.hq)((q) => q<{ t: string }>("select public.create_invitation($1, $2, 'courier') t", ["10000000-0000-0000-0000-0000000000f0", email])))[0]!.t;
    await as(user)((q) => q("select public.accept_invitation($1)", [token]));
    await as(user)((q) => q("select public.upsert_my_courier_profile($1)", [JSON.stringify({ vehicle_type: "car", capacity_parcels: 10, max_weight_grams: 40000,
      service_radius_miles: 15, home_lat: 29.42, home_lng: -98.49 })]));
    await withService(null, (q) => q("select public.record_identity_event($1, 'mfa_enrolled', 'local', 'aal2')", [user]));
    await as(U.hq)((q) => q("select public.set_courier_verification($1, 'verified', 'verified', $2, 'synthetic')", [user, chicagoDay(10)]));
    const check = (await as(user)((q) => q<{ id: string }>("select public.request_screening(true, 'consent-v1')::text id")))[0]!.id;
    const r = new SimulatedScreeningProvider().result(check);
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
    await as(U.hq)((q) => q("select public.set_courier_status($1, 'active', 'onboarding complete')", [user]));
    ctx.courier = user;

    await tick("b82-int-3"); await tick("b82-int-4");   // real clock: 10 days out -> the 14-day reminder, once
    const events = async () => (await sql<{ kind: string }>("select kind from public.document_expiry_events where courier_user_id = $1 order by id", [user])).map((x) => x.kind);
    expect(await events()).toEqual(["reminder_14"]);
    const notes = await sql<{ channel: string; status: string }>("select channel, status from public.notifications where dedupe_key like $1 order by channel", [`doc-expiry:${user}:%`]);
    expect(notes.map((n) => n.channel)).toEqual(["email", "in_app"]);
    const outbound = (await sql<{ n: number }>(`select count(*)::int n from public.notification_deliveries d join public.notifications n on n.id = d.notification_id
      where n.dedupe_key like $1 and d.outcome not in ('delivered_in_app', 'blocked_external_disabled')`, [`doc-expiry:${user}:%`]))[0]!.n;
    expect(outbound).toBe(0);   // capture-only: in-app delivery at most, external channels blocked
    expect((await wf22(user))?.steps).toEqual(expect.arrayContaining(["threshold", "renewal_intent"]));

    // controlled clock (the same sweep the tick runs): 5 days on -> review; 11 days on -> automatic restriction
    await svc("select public.document_expiry_sweep(now() + interval '5 days')");
    await svc("select public.document_expiry_sweep(now() + interval '11 days')");
    await svc("select public.document_expiry_sweep(now() + interval '12 days')");
    expect(await events()).toEqual(["reminder_14", "reminder_7", "restricted"]);
    const restricted = (await sql<{ s: string }>("select document_status s from public.courier_profiles where user_id = $1", [user]))[0]!.s;
    expect(restricted).toBe("expired");
    expect((await wf22(user))?.steps).toEqual(expect.arrayContaining(["eligibility_review", "documents_expired", "restriction"]));
    // reinstatement is a human verification, never automatic
    await as(U.hq)((q) => q("select public.set_courier_verification($1, 'verified', 'verified', $2, 'synthetic')", [user, chicagoDay(365)]));
    const done = await wf22(user);
    expect(done).toMatchObject({ status: "completed", outcome: "reinstated" });
    evidence.WF22 = { courier: user, expiry_events: await events(), notifications: notes, outbound_deliveries: outbound, document_status_at_expiry: restricted, workflow: done,
      entry: "set_courier_verification(+10d) → worker tick ×2 → document_expiry_sweep(+5d, +11d, +12d) → set_courier_verification (human renewal)" };
  });

  it("support: a customer asks; an overdue request becomes an intervention; ops replies in-app; the intervention resolves", async () => {
    await sql(`update app_private.settings set value = '{"normal":1440,"urgent":0}' where key = 'support_sla_minutes'`);   // prerequisite: urgent SLA due immediately
    const ref = uniq("B82-SUP");
    const order = (await as(U.customer)((q) => q<{ id: string }>("select public.create_customer_order($1, $2)::text id",
      [JSON.stringify({ ...template, merchant_reference: ref }), `idem-${ref}`])))[0]!.id;
    ctx.request = (await as(U.customer)((q) => q<{ id: string }>("select public.open_support_request($1, 'damage_or_loss', 'The box arrived crushed and wet (synthetic).')::text id", [order])))[0]!.id;
    await expect(as(U.pearl)((q) => q("select public.open_support_request($1, 'other', 'not my order, should be refused')", [order]))).rejects.toThrow(/order not found/);
    const opened = (await sql<{ priority: string; status: string }>("select priority, status from public.support_requests where id = $1", [ctx.request]))[0]!;
    expect(opened).toMatchObject({ priority: "urgent", status: "open" });
    await tick("b82-int-5", { evaluate: true });
    const iv = async () => (await sql<{ status: string; owner_role: string }>("select status, owner_role from public.interventions where source = 'support' and entity_id = $1 order by id desc limit 1", [ctx.request]))[0];
    expect(await iv()).toMatchObject({ status: "open", owner_role: "dispatcher" });
    await expect(as(U.customer)((q) => q("select public.respond_support_request($1, 'I answer myself', false)", [ctx.request]))).rejects.toThrow(/support staff only/);
    await as(U.ops)((q) => q("select public.respond_support_request($1, 'We are sorry. A replacement is booked for this afternoon.', false)", [ctx.request]));
    await tick("b82-int-6", { evaluate: true });
    const reply = (await sql<{ status: string; channel: string }>("select n.status, n.channel from public.notifications n where n.source_topic = 'support.responded' and n.recipient_user_id = $1 order by n.id desc limit 1", [U.customer]))[0];
    expect(reply?.channel).toBe("in_app");
    expect((await iv())?.status).not.toBe("open");
    await as(U.customer)((q) => q("select public.close_support_request($1)", [ctx.request]));
    const final = (await sql<{ status: string }>("select status from public.support_requests where id = $1", [ctx.request]))[0]!.status;
    expect(final).toBe("closed");
    evidence.support = { request: ctx.request, priority: opened.priority, intervention_after_reply: (await iv())?.status, reply_notification: reply, final_status: final,
      entry: "create_customer_order → open_support_request → worker tick(evaluate: refresh_interventions) → respond_support_request → tick → close_support_request" };
  });
});
