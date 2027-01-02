import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeModel } from "../fake-model.mjs";
import { closePool, withService } from "@/server/db";
import { LocalFsStore } from "@/server/adapters/storage";
import { storeEvidence } from "@/server/services/evidence";
import { carryOut } from "@/server/services/agent-actions";
import { runAgentForEvent } from "@/server/services/agents";
import { runEvaluation } from "@/server/services/ai-evaluation";
import { answer } from "@/server/services/assistant";
import { merchantFollowup, supportReply } from "@/server/services/drafts";
import { readOrders } from "@/server/services/intake";
import { checkPhotos } from "@/server/services/photo-check";
import { as, bookReady, ORG, svc, U, uniq } from "./_flows";

/** The AI features from the question to the record, with the real client library talking to a strict stand-in for the AI company. */
let ai: Awaited<ReturnType<typeof startFakeModel>>, dir: string;
const KEYS = ["INFERENCE_PROVIDER", "INFERENCE_MODEL", "INFERENCE_INPUT_USD_PER_MTOK", "INFERENCE_OUTPUT_USD_PER_MTOK", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"], before = KEYS.map((k) => process.env[k]);
const flip = (key: string, on: boolean) => as(U.hq)((q) => q("select public.set_switch($1, $2, 'integration test')", [key, on]));
const hq = { user: U.hq, role: "owner" }, talk = () => svc<{ role: string; body: string; looked_at: string[]; ai: boolean }>("select role, body, looked_at, ai from public.assistant_messages where user_id = $1 order by id", [U.hq]);
const spent = async () => (await svc<{ c: number }>("select spent_cents c from public.inference_budgets where period = date_trunc('month', current_date)::date"))[0]!.c;
const sent = () => JSON.stringify(ai.seen.map((s) => s.body));

beforeAll(async () => {
  ai = await startFakeModel(); dir = await mkdtemp(path.join(tmpdir(), "ai-photos-"));
  ["anthropic", "test-model", "1", "5", "test", ai.url].forEach((v, i) => { process.env[KEYS[i]!] = v; });
});
afterAll(async () => { KEYS.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }); await ai.stop(); await rm(dir, { recursive: true, force: true }); await closePool(); });

describe("the agent operating system", () => {
  it("answers the ready-made questions without any AI, and refuses free ones while it is off", async () => {
    await answer(as(U.hq), hq, { ready: "late" });
    expect((await talk()).at(-1)).toMatchObject({ role: "assistant", ai: false, looked_at: ["Orders that are late"] });
    for (const r of ["needs", "shift", "waiting", "orders", "week"]) await answer(as(U.hq), hq, { ready: r });
    await expect(answer(as(U.hq), hq, { question: "Which orders are late?" })).rejects.toThrow("switched off");
    await expect(readOrders({ text: "Bring a parcel to Ana Example" }, { user: U.alamo, org: ORG.alamo })).rejects.toThrow("switched off");
    expect(ai.seen).toHaveLength(0);                                            // nothing left this machine
  });

  it("starts only after a budget, the main switch and a passed answer test", async () => {
    await expect(runEvaluation(U.hq)).rejects.toThrow("switched off");
    expect(await svc("select 1 from public.ai_evaluations")).toHaveLength(0);     // a closed gate is not a failed test
    await as(U.hq)((q) => q("select public.set_inference_budget(current_date, 3000)"));
    await flip("ai_model", true);
    await expect(flip("ai_assistant", true)).rejects.toThrow("answer test first");
    const r = await runEvaluation(U.hq);
    const [e] = await svc<{ detail: { name: string; ok: boolean; error: string | null }[] }>("select detail from public.ai_evaluations");
    expect(e!.detail.filter((c) => !c.ok)).toEqual([]);
    expect(r).toEqual({ ok: true, passed: 10, cases: 10 });
    for (const k of ["ai_assistant", "ai_intake", "ai_drafts", "ai_photo_check"]) await flip(k, true);
    const open = await svc<{ n: number; cost: number }>("select count(*) filter (where status <> 'ok')::int n, sum(cost_cents)::int cost from public.ai_calls");
    expect(open[0]!.n).toBe(0); expect(await spent()).toBe(open[0]!.cost);        // every unused reserve came back
  });

  it("looks things up as the person, hides courier names, and suggests without acting", async () => {
    const order = await bookReady(ORG.alamo, U.alamo, uniq("AI")); ai.seen.length = 0;
    const [{ n: name } = { n: "" }] = await as(U.hq)((q) => q<{ n: string }>("select public.person_name($1) n", [U.eve]));
    await svc("insert into public.courier_availability (courier_user_id, during) values ($1, tstzrange(now() - interval '1 hour', now() + interval '3 hours')) on conflict do nothing", [U.eve]).catch(() => undefined);
    await answer(as(U.hq), hq, { question: `Is ${name} on shift?` });
    const last = (await talk()).at(-1)!;
    expect(last).toMatchObject({ ai: true, looked_at: ["Couriers on shift"] }); expect(last.body).toContain(name); expect(last.body).not.toMatch(/\[C\d/);
    expect(name).not.toBe(""); expect(sent()).not.toMatch(new RegExp(`\\b${name}\\b`, "i"));

    await answer(as(U.hq), hq, { question: "What should we plan next?" });
    const [s] = await svc<{ id: string; kind: string; status: string }>("select id::text, kind, status from public.agent_actions");
    expect(s).toMatchObject({ kind: "plan_area", status: "pending" });
    const route = () => svc<{ r: string | null }>("select route_id::text r from public.delivery_orders where id = $1", [order]).then((x) => x[0]!.r);
    expect(await route()).toBeNull();                                            // still only a suggestion
    await expect(withService(U.fin, (q) => carryOut(q, s!.id))).rejects.toThrow("operations member");
    expect(await withService(U.ops, (q) => carryOut(q, s!.id))).toMatch(/^Planned 1 route/);
    expect(await route()).not.toBeNull();
    await expect(withService(U.ops, (q) => carryOut(q, s!.id))).rejects.toThrow("already dealt with");
    expect(await svc("select 1 from public.agent_actions where status = 'done' and decided_by = $1", [U.ops])).toHaveLength(1);

    await answer(as(U.hq), hq, { question: "Offer the next route" });
    const [o] = await svc<{ id: string }>("select id::text from public.agent_actions where kind = 'offer_route' and status = 'pending'");
    expect(await withService(U.ops, (q) => carryOut(q, o!.id))).toMatch(/Offered to|Nobody can take|Not offered|Held/);
  });

  it("a finance person gets neither couriers nor suggestions", async () => {
    ai.seen.length = 0;
    await answer(as(U.fin), { user: U.fin, role: "finance" }, { question: "Which orders are late?" });
    const names = (ai.seen[0]!.body.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("last_seven_days"); expect(names).not.toContain("couriers_on_shift"); expect(names.some((n) => n.startsWith("suggest"))).toBe(false);
  });

  it("reads orders from text and files, never adds a number the message lacks, and keeps no source", async () => {
    const who = { user: U.alamo, org: ORG.alamo };
    const typed = await readOrders({ text: "Please collect from Alamo Florist, 100 Main Plaza, San Antonio 78205 and bring 2 boxes to Dana Example, 200 E Houston St, San Antonio 78205, phone 210-555-0142." }, who);
    expect(typed).toMatchObject({ source: "text", items: [{ recipient_phone: "210-555-0142", package_count: 2, check: [] }] });
    const made = await readOrders({ text: "Please bring a parcel to Dana Example, 200 Houston St. Do not invent anything." }, who);
    expect(made.items[0]).toMatchObject({ recipient_phone: "" }); expect(made.items[0]!.check).toContain("recipient phone");
    expect(await readOrders({ file: Buffer.from("%PDF-1.4 test") }, who)).toMatchObject({ source: "pdf", items: [{ recipient_name: "File Example" }] });
    await expect(readOrders({ file: Buffer.from("%PDF-1.4 FAKE long file") }, who)).rejects.toThrow("too long");
    await expect(readOrders({ file: Buffer.from("PK plain zip") }, who)).rejects.toThrow("Upload a PDF");
    await expect(readOrders({ text: "Thank you for the invoice, all good." }, who)).rejects.toThrow("No delivery order");
    expect(JSON.stringify(await svc("select * from public.ai_calls"))).not.toMatch(/Dana|Houston|0142/);
  });

  it("drafts a reply, and a follow-up even when the AI fails", async () => {
    expect(await supportReply({ category: "billing", order: null, message: "Why two invoices?" }, { user: U.ops })).toMatch(/^Hi/);
    const p = { name: "Test Bakery", category: "bakery", perDay: 5, stage: "QUALIFIED", consent: true, reason: "interest" as const };
    expect(await merchantFollowup(p, { user: U.hq })).toMatchObject({ ai: true });
    expect(await merchantFollowup({ ...p, name: "FAKE error" }, { user: U.hq })).toMatchObject({ ai: false, subject: "Ziplogistics deliveries for FAKE error" });
  });

  it("flags an unclear photo, leaves the delivery alone, and looks at each photo once", async () => {
    const store = new LocalFsStore(dir), order = await bookReady(ORG.alamo, U.alamo, uniq("AIP"));
    const { planAndAssign } = await import("./_flows"); const [r] = await planAndAssign([order]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(uniq("photo"))]);
    await as(r!.courier)((q) => storeEvidence(q, store, { orderId: order, kind: "pickup_photo", bytes: jpg, contentType: "image/jpeg" }));
    const was = await svc<{ status: string }>("select status from public.delivery_orders where id = $1", [order]);
    // two wait and there is room for one: the newest goes first, so a backlog never holds up today's
    const newer = Buffer.concat([jpg, Buffer.from("newer")]);
    await as(r!.courier)((q) => storeEvidence(q, store, { orderId: order, kind: "pickup_photo", bytes: newer, contentType: "image/jpeg" }));
    expect(await checkPhotos(1, () => store)).toEqual({ checked: 1, flagged: 1 });
    expect(await svc("select (e.created_at = (select max(created_at) from public.evidence_objects where order_id = $1)) newest from public.photo_checks c join public.evidence_objects e on e.id = c.evidence_id where c.order_id = $1", [order])).toEqual([{ newest: true }]);
    expect(await checkPhotos(5, () => store)).toEqual({ checked: 1, flagged: 1 });
    expect(await checkPhotos(5, () => store)).toEqual({ checked: 0, flagged: 0 });
    const [c] = await as(U.ops)((q) => q<{ id: string; verdict: string }>("select evidence_id::text id, verdict from public.photo_checks where order_id = $1", [order]));
    expect(c!.verdict).toBe("unclear");
    await as(U.ops)((q) => q("select public.decide_photo_check($1, 'fine')", [c!.id]));
    expect(await svc("select status from public.delivery_orders where id = $1", [order])).toEqual(was);
  });

  it("says plainly when the AI refuses, breaks or runs on, and charges what was used", async () => {
    const at = await spent(), n = () => svc<{ reason: string; cost_cents: number }>("select reason, cost_cents from public.ai_calls where status = 'failed' order by created_at desc limit 1").then((x) => x[0]!);
    await expect(answer(as(U.hq), hq, { question: "FAKE refusal" })).rejects.toThrow("declined"); expect(await n()).toMatchObject({ reason: "refusal", cost_cents: 1 });
    await expect(answer(as(U.hq), hq, { question: "FAKE too long" })).rejects.toThrow("too long"); expect(await n()).toMatchObject({ reason: "max_tokens", cost_cents: 1 });
    await expect(answer(as(U.hq), hq, { question: "FAKE error" })).rejects.toThrow("did not answer"); expect(await n()).toMatchObject({ reason: "provider_error: provider error 500", cost_cents: 0 });
    expect(await spent()).toBe(at + 2);
    expect((await talk()).some((m) => m.body.includes("FAKE"))).toBe(false);       // a failed question leaves no half conversation
  });

  it("the background agents stay on fixed rules until their own switch is on", async () => {
    const run = () => withService(null, (q) => runAgentForEvent(q, "MERCHANT_INTEREST_RECEIVED", null, {}));
    ai.seen.length = 0;
    expect((await run()).meta.mode).toBe("deterministic_fallback"); expect(ai.seen).toHaveLength(0);
    await flip("ai_agents", true); await run(); expect(ai.seen).toHaveLength(1);
    await flip("ai_agents", false);
  });

  it("one switch stops all of it, and a used-up budget does too", async () => {
    const used = await spent(); await as(U.hq)((q) => q("select public.set_inference_budget(current_date, $1)", [used]));
    await expect(answer(as(U.hq), hq, { question: "Which orders are late?" })).rejects.toThrow("budget is used up");
    await as(U.ops)((q) => q("select public.set_switch('ai_model', false, 'integration test')"));
    ai.seen.length = 0;
    await expect(answer(as(U.hq), hq, { question: "Which orders are late?" })).rejects.toThrow("switched off");
    expect(await checkPhotos(5)).toEqual({ checked: 0, flagged: 0 }); expect(ai.seen).toHaveLength(0);
    for (const k of ["ai_assistant", "ai_intake", "ai_drafts", "ai_photo_check"]) await flip(k, false);
  });
});
