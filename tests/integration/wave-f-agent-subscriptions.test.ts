import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withAnon, withService } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { as, bookReady, svc, TERRITORY, U, ORG, uniq } from "./_flows";

/**
 * B64: every one of the eight agents is reached from a real business entry point (an RPC or service the application calls),
 * through the outbox and the worker, to a persisted governed run. Nothing calls a handler or an agent directly; fixtures only
 * set prerequisites (the clock for offer expiry, a ledger fault for FINN). Runs use the default inference config (disabled),
 * so every run is the deterministic fallback with the reason recorded: no inference is charged.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const drain = async () => { for (let i = 0; i < 20; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) return; } };
const since = new Date();
type Run = { agent: string; trigger: string; status: string; mode: string; action: string | null; event_type: string | null; proposal: Record<string, unknown> | null; fallback_reason: string | null };
const runs = async (agent: string, eventType: string) => (await admin.query<Run>(
  `select agent_code agent, trigger, status, mode, action, event_type, proposal, fallback_reason from public.agent_runs
    where agent_code = $1 and event_type = $2 and created_at >= $3 order by created_at`, [agent, eventType, since])).rows;
const events = async (topic: string, aggregate: string) => (await admin.query<{ status: string; attempts: number; last_error: string | null }>(
  "select status, attempts, last_error from app_private.outbox where topic = $1 and aggregate_id = $2", [topic, aggregate])).rows;
const routeOf = async (order: string) => (await svc<{ r: string | null }>("select route_id::text r from public.delivery_orders where id = $1", [order]))[0]!.r!;
const governed = (r: Run | undefined, action: string) => {
  expect(r).toBeDefined();
  expect(r!.action).toBe(action);
  expect(["proposed", "escalated"]).toContain(r!.status);           // confidence below threshold escalates to a human; never auto-applied
  expect(r!.mode).toBe("deterministic_fallback");
  expect(r!.fallback_reason).toBeTruthy();
};

afterAll(async () => { await admin.end(); await closePool(); });

describe("B64 agent workforce: business event -> outbox -> worker -> governed run", () => {
  it("ATLAS: a merchant releasing an order for pickup (ORDER_CREATED)", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("ATLAS"));
    await drain();
    const r = (await runs("ATLAS", "ORDER_CREATED")).find((x) => x.proposal?.order === id);
    governed(r, "route_plan.propose");
    expect(r!.trigger).toBe("order.status_changed");
    expect(Number(r!.proposal!.readyOrders)).toBeGreaterThanOrEqual(1);
  });

  it("PULSE: dispatch finds nobody available for a route (CAPACITY_SHORTAGE), reported once per hour", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("PULSE"));
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 20 * 3600_000)));   // past every courier's availability
    const route = await routeOf(id);
    const first = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    expect(first.offers).toHaveLength(0);
    expect(first.ranked.every((x) => !x.eligible)).toBe(true);
    await withService(U.ops, (q) => dispatchRoute(q, route, 2));                       // retried dispatch: no duplicate shortage
    expect(await events("capacity.shortage", route)).toHaveLength(1);
    await drain();
    expect(await events("capacity.shortage", route)).toEqual([{ status: "done", attempts: 1, last_error: null }]);
    const r = (await runs("PULSE", "CAPACITY_SHORTAGE")).find((x) => x.proposal !== null || x.status !== "proposed");
    governed(r, "forecast.publish");
  });

  it("RELAY: a courier rejects an offer, and an offer expires on the worker timer (DISPATCH_TIMEOUT)", async () => {
    const id = await bookReady(ORG.pearl, U.pearl, uniq("RELAY"));
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 60 * 60000)));
    const route = await routeOf(id);
    const { offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 2, 5));
    expect(offers).toHaveLength(2);                                                    // eve and ezra are both available
    await as(offers[0]!.courier)((q) => q("select public.reject_offer($1, 'too far today')", [offers[0]!.offerId]));
    expect(await events("offer.rejected", route)).toHaveLength(1);
    await drain();
    const rejected = await runs("RELAY", "DISPATCH_TIMEOUT");
    expect(rejected.filter((x) => x.trigger === "offer.rejected")).toHaveLength(1);
    governed(rejected[0], "dispatch.recommend");

    // the remaining offer's expiry passes (controlled clock); the worker's own tick expires it -- no ops button involved
    {
      await admin.query("update public.route_offers set expires_at = now() - interval '1 second' where id = $1", [offers[1]!.offerId]);
      await tick("b64-test", { evaluate: false });
      expect((await svc<{ status: string }>("select status from public.route_offers where id = $1", [offers[1]!.offerId]))[0]!.status).toBe("expired");
      expect(await events("offer.expired", route)).toHaveLength(1);
      await drain();
      expect((await runs("RELAY", "DISPATCH_TIMEOUT")).filter((x) => x.trigger === "offer.expired")).toHaveLength(1);
    }
  });

  it("GUARDIAN: route economics turn negative after a cancellation (POLICY_EXCEPTION) and the policy action is flagged", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("GUARD"));
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 15 * 60000)));
    const route = await routeOf(id);
    const others = await svc<{ id: string }>("select id::text from public.delivery_orders where route_id = $1", [route]);
    for (const o of others) await withService(U.ops, (q) => q("select public.transition_order($1, 'cancelled', 'merchant cancelled')", [o.id]));
    const { economics, offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 2));
    expect(offers).toHaveLength(0);
    expect(economics?.status).toBe("rejected");
    await drain();
    const r = (await runs("GUARDIAN", "POLICY_EXCEPTION")).at(-1);
    governed(r, "risk.flag");
    expect(r!.trigger).toBe("route.economics_rejected");
  });

  it("GUARDIAN: a route made unprofitable by a pay raise, with time left, is deferred (route.economics_deferred), not rejected", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("DEFER"));
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3 * 3600000)));
    const route = await routeOf(id);
    // operations proposes a pay well above what the route's revenue supports (B24): the route is held, not offered
    const [{ e }] = await withService(U.ops, (q) => q<{ e: { status: string } }>("select public.revalidate_route_economics($1, 9000) e", [route])) as [{ e: { status: string } }];
    expect(e.status).toBe("deferred");
    expect(await events("route.economics_deferred", route)).toHaveLength(1);
    await drain();
    const r = (await runs("GUARDIAN", "POLICY_EXCEPTION")).filter((x) => x.trigger === "route.economics_deferred").at(-1);
    governed(r, "risk.flag");
  });

  it("CLARA: an exception opened by operations (CUSTOMER_ISSUE) gets a capture-only draft", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("CLARA"));
    await as(U.ops)((q) => q("select public.open_exception('damaged_package', $1, 'box crushed at pickup')", [id]));
    await drain();
    const r = (await runs("CLARA", "CUSTOMER_ISSUE")).at(-1);
    governed(r, "message.draft");
    expect(r!.trigger).toBe("exception.opened");
  });

  it("NEXUS: landing-page merchant interest (MERCHANT_INTEREST_RECEIVED); no outreach is sent", async () => {
    const email = `${uniq("nexus")}@example.test`;
    await withAnon((q) => q("select public.submit_merchant_interest($1)", [JSON.stringify({ business_name: "Synthetic Bakery", contact_email: email, consent_to_contact: true })]));
    await drain();
    const r = (await runs("NEXUS", "MERCHANT_INTEREST_RECEIVED")).at(-1);
    governed(r, "followup.propose");
    // the proposal is a follow-up suggestion only: no message of any kind (not even a draft) is created for the prospect
    const msgs = await svc<{ n: number }>("select count(*)::int n from public.notifications where source_topic = 'prospect.created' or recipient_hint = $1", [email]);
    expect(msgs[0]!.n).toBe(0);
  });

  it("SAGE: operations closes the day (DAILY_OPERATIONS_CLOSED); FINN only when the books differ", async () => {
    await as(U.ops)((q) => q("select public.close_operating_day('2026-02-02')"));
    await drain();
    const r = (await runs("SAGE", "DAILY_OPERATIONS_CLOSED")).at(-1);
    governed(r, "briefing.summarize");
    expect(r!.proposal).toMatchObject({ day: "2026-02-02" });
    expect(await events("finance.reconciliation_difference", "2026-02-02")).toHaveLength(0);
  });

  it("FINN: a ledger difference found at the daily close (RECONCILIATION_DIFFERENCE) proposes an investigation", async () => {
    // prerequisite fault only: an unbalanced entry the guards would refuse, written by the superuser; the close must detect it
    await admin.query("set session_replication_role = replica");
    await admin.query(`insert into public.journal_entries (id, idempotency_key, kind, memo) values ('00000000-0000-0000-0000-0000000b6401', 'b64-int-fault', 'adjustment', 'injected fault')`);
    await admin.query(`insert into public.journal_lines (entry_id, line_no, account_code, amount_cents) values ('00000000-0000-0000-0000-0000000b6401', 1, '1000', 250)`);
    await admin.query("set session_replication_role = origin");
    const [c] = await as(U.ops)((q) => q<{ m: { reconciled: boolean } }>("select public.close_operating_day('2026-02-03') m"));
    expect(c!.m.reconciled).toBe(false);
    await drain();
    const r = (await runs("FINN", "RECONCILIATION_DIFFERENCE")).at(-1);
    governed(r, "reconciliation.investigate");
    expect(r!.proposal).toMatchObject({ trialBalanceCents: 250, unbalancedEntries: 1 });
    // FINN proposes; it moves no money: the ledger is unchanged by the run
    expect((await admin.query("select count(*)::int n from public.journal_entries where posted_at >= $1", [since])).rows[0].n).toBe(1);
  });

  it("a disabled agent is reached by its event but does nothing (status killed, no proposal), and resumes when re-enabled", async () => {
    await as(U.hq)((q) => q("select public.set_agent_enabled('SAGE', false, 'B64 kill switch test')"));
    await as(U.ops)((q) => q("select public.close_operating_day('2026-02-04')"));
    await drain();
    expect(await events("operations.day_closed", "2026-02-04")).toEqual([{ status: "done", attempts: 1, last_error: null }]);
    const killed = (await runs("SAGE", "DAILY_OPERATIONS_CLOSED")).at(-1)!;
    expect(killed).toMatchObject({ status: "killed", action: null, proposal: null });
    await as(U.hq)((q) => q("select public.set_agent_enabled('SAGE', true)"));
    await as(U.ops)((q) => q("select public.close_operating_day('2026-02-05')"));
    await drain();
    governed((await runs("SAGE", "DAILY_OPERATIONS_CLOSED")).at(-1), "briefing.summarize");
  });

  it("every agent in the matrix has an independently observed run in this file", async () => {
    const seen = (await admin.query<{ agent: string }>("select distinct agent_code agent from public.agent_runs where created_at >= $1 and event_type is not null", [since])).rows.map((x) => x.agent).sort();
    expect(seen).toEqual(["ATLAS", "CLARA", "FINN", "GUARDIAN", "NEXUS", "PULSE", "RELAY", "SAGE"]);
  });
});
