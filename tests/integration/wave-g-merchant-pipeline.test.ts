import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { closePool, withAnon } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { as, deliverOne, ORG, svc, U, uniq } from "./_flows";

/**
 * B67 merchant pipeline, driven only through entry points: the landing-page RPC, staff commands (qualify_prospect,
 * record_validation_step, advance_prospect, set_merchant_agreement), a real delivery, and the worker (outbox subscriber
 * + tick sweep). This file never writes pipeline rows, tasks, drafts or assessments. Evidence is written to
 * docs/execution/evidence/merchant-pipeline.json.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };
const stage = async (p: string) => (await svc<{ s: string }>("select pipeline_stage s from public.merchant_prospects where id = $1", [p]))[0]!.s;
const tasks = async (p: string) => (await svc<{ kind: string; status: string; detail: Record<string, unknown> }>(
  "select kind, status, detail from public.prospect_tasks where prospect_id = $1 order by created_at, kind", [p]));
const trail: { step: string; stage: string; observed: string }[] = [];
const note = async (p: string, step: string, observed: string) => { trail.push({ step, stage: await stage(p), observed }); };

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/merchant-pipeline.json", JSON.stringify({
    generated_by: "tests/integration/wave-g-merchant-pipeline.test.ts", environment: "local disposable database (VERIFIED_LOCAL at most)",
    note: "synthetic prospect; no message was sent; stages are derived by the database, drafts and assessments recorded by the worker",
    trail }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B67 merchant pipeline (worker-driven automation)", () => {
  const email = `${uniq("pipe")}@prospect.test`.toLowerCase();
  let p = "";

  it("interest -> qualification task (DB) and follow-up draft (worker subscriber), nothing sent", async () => {
    await withAnon((q) => q("select public.submit_merchant_interest($1)", [JSON.stringify({ business_name: "Synthetic Pipeline Bakery", contact_email: email,
      consent_to_contact: true, postal_code: "78215", est_daily_orders: 8, category: "bakery" })]));
    p = (await svc<{ id: string }>("select id::text from public.merchant_prospects where contact_email = $1", [email]))[0]!.id;
    expect(await stage(p)).toBe("INTEREST_RECEIVED");
    expect((await tasks(p)).map((t) => t.kind)).toEqual(["qualify"]);          // the draft waits for the subscriber
    const before = (await admin.query<{ n: number }>("select count(*)::int n from public.notifications")).rows[0]!.n;
    await drain();
    const draft = (await tasks(p)).find((t) => t.kind === "review_followup_draft");
    expect(draft?.status).toBe("open");
    expect(String(draft?.detail.body)).toContain("founder to personalise");
    expect(draft?.detail.sendable).toBe(true);
    expect((await admin.query<{ n: number }>("select count(*)::int n from public.notifications")).rows[0]!.n).toBe(before);
    const ev = (await admin.query<{ status: string }>(`select status from app_private.outbox where topic = 'prospect.pipeline_changed' and aggregate_id = $1`, [p])).rows;
    expect(ev.map((e) => e.status)).toEqual(["done"]);                         // consumed by the subscriber, not skipped
    await note(p, "submit_merchant_interest + worker", "qualify task; follow-up draft recorded as a review item; 0 notifications");
  });

  it("qualification (human) -> pricing assessment from the active policies (worker) -> interview task", async () => {
    const r = (await as(U.ops)((q) => q<{ r: { result: string; score: number } }>("select public.qualify_prospect($1, $2) r",
      [p, JSON.stringify({ decision_maker: true, delivery_need: true, window_fit: true })])))[0]!.r;
    expect(r).toMatchObject({ result: "qualified", score: 5 });
    expect(await stage(p)).toBe("QUALIFIED");
    await drain();
    const [a] = await svc<{ a: { pricingVersion: string; distanceBasis: string; bands: { loadedMiles: number; batchSize: number; priceCents: number; viable: boolean }[];
      monthly: { deliveries: number; revenueCents: number } | null; caveats: string[] } }>("select pricing_assessment a from public.merchant_prospects where id = $1", [p]);
    const active = (await svc<{ v: string }>("select (public.active_policy('merchant_pricing')).version v"))[0]!.v;
    expect(a!.a.pricingVersion).toBe(active);
    expect(a!.a.distanceBasis).toBe("planning_band");
    expect(a!.a.bands).toHaveLength(8);
    expect(a!.a.bands.every((b) => Number.isInteger(b.priceCents) && b.priceCents > 0)).toBe(true);
    expect(a!.a.monthly?.deliveries).toBe(8 * 22);
    expect(a!.a.caveats.join(" ")).toContain("not routed");
    expect(await stage(p)).toBe("QUALIFIED");                                   // the interview is not skipped
    expect((await tasks(p)).find((t) => t.kind === "interview")?.status).toBe("open");
    await note(p, "qualify_prospect + worker", `assessment ${a!.a.pricingVersion}, typical 5 mi standalone ${a!.a.bands.find((b) => b.loadedMiles === 5 && b.batchSize === 1)!.priceCents}¢`);
  });

  it("interview -> pricing review -> price accepted -> commitment review -> pilot committed -> onboarding (human evidence only)", async () => {
    await as(U.hq)((q) => q("select public.record_validation_step($1, 'INTERVIEWED', $2)", [p, JSON.stringify({ interviewed_on: "2026-12-14", notes: "synthetic interview: weekday wholesale runs" })]));
    expect(await stage(p)).toBe("PRICING_REVIEW");
    await as(U.hq)((q) => q("select public.record_validation_step($1, 'INTERESTED', $2)", [p, JSON.stringify({ stated_need: "weekday wholesale runs" })]));
    await as(U.hq)((q) => q("select public.record_validation_step($1, 'PRICE_ACCEPTED', $2)", [p, JSON.stringify({ price_cents: 1300, accepted_by: "Synthetic Owner", evidence_ref: "synthetic-notes" })]));
    expect(await stage(p)).toBe("PRICE_ACCEPTED");
    expect((await tasks(p)).find((t) => t.kind === "commitment_review")?.detail.onboarding_recommendation).toBeTruthy();
    await as(U.hq)((q) => q("select public.record_validation_step($1, 'PILOT_COMMITTED', $2)", [p, JSON.stringify({ signed_ref: "synthetic-pilot-01", committed_by: "Synthetic Owner" })]));
    expect(await stage(p)).toBe("PILOT_COMMITTED");
    await as(U.ops)((q) => q("select public.advance_prospect($1, 'onboarding', 'linked', $2)", [p, ORG.pearl]));
    expect(await stage(p)).toBe("ONBOARDING");
    const elig = (await as(U.ops)((q) => q<{ e: { eligible: boolean; missing: string[] } }>("select public.merchant_activation_eligibility($1) e", [p])))[0]!.e;
    await note(p, "validation evidence + advance_prospect", `activation missing: ${elig.missing.join(", ") || "none"}`);
    expect(elig.eligible).toBe(elig.missing.length === 0);
  });

  it("activation gates + a real delivery -> ACTIVE on the worker tick; no orders for 15 days -> AT_RISK + draft", async () => {
    await as(U.hq)((q) => q("select public.set_merchant_agreement($1, $2, 'pilot terms')", [ORG.pearl, JSON.stringify({ standard_cents: 1300 })]));
    expect((await as(U.ops)((q) => q<{ e: { eligible: boolean } }>("select public.merchant_activation_eligibility($1) e", [p])))[0]!.e.eligible).toBe(true);
    await tick(uniq("pipe-worker"));
    expect(await stage(p)).toBe("ONBOARDING");                                  // eligible, but no completed delivery yet
    await deliverOne(ORG.pearl, U.pearl, uniq("PIPE"));
    await tick(uniq("pipe-worker"));
    expect(await stage(p)).toBe("ACTIVE");
    expect((await tasks(p)).find((t) => t.kind === "activation_review")?.status).toBe("done");
    await note(p, "set_merchant_agreement + delivery + worker tick", "ACTIVE; activation task closed");

    await admin.query("update public.delivery_orders set created_at = now() - interval '15 days' where organization_id = $1", [ORG.pearl]);   // time passes (prerequisite)
    await as(U.hq)((q) => q("select public.close_prospect_task(id, 'cancelled', 'superseded by a call') from public.prospect_tasks where prospect_id = $1 and kind = 'review_followup_draft' and status = 'open'", [p]));
    await tick(uniq("pipe-worker"));
    expect(await stage(p)).toBe("AT_RISK");
    await drain();
    const t = await tasks(p);
    expect(t.find((x) => x.kind === "retention_review")?.status).toBe("open");
    expect(t.filter((x) => x.kind === "review_followup_draft" && x.status === "open").map((x) => x.detail.reason)).toEqual(["at_risk"]);
    await note(p, "15 quiet days + worker tick + subscriber", "AT_RISK; retention review and at-risk draft (not sent)");
  });
});
