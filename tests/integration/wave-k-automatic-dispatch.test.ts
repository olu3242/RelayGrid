import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool } from "@/server/db";
import { drainReplan } from "@/server/worker";
import { as, bookReady, ORG, TERRITORY, U, uniq } from "./_flows";

const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
const flip = (k: string, on: boolean) => as(U.hq)((q) => q("select public.set_switch($1, $2, 'integration test')", [k, on]));
afterAll(async () => { await admin.end(); await closePool(); });

describe("B110 automatic dispatch", () => {
  const replan = () => sql("select app_private.request_replan($1, 'test')", [TERRITORY]);
  const offers = () => sql<{ n: number }>("select count(*)::int n from public.route_offers where created_by is null and status = 'open'").then((r) => r[0]!.n);
  it("offers by itself only inside its limits, and stops at once", async () => {
    await sql("update public.ops_alerts set status = 'resolved', resolved_at = now() where status <> 'resolved'");
    await bookReady(ORG.alamo, U.alamo, uniq("K")); await bookReady(ORG.alamo, U.alamo, uniq("K"));          // two together pay for a route
    await replan(); expect(await drainReplan("worker.k")).toBeNull(); expect(await offers()).toBe(0);                     // off

    await flip("automatic_dispatch", true);
    await as(U.hq)((q) => q("select public.set_dispatch_limits('{\"from\":\"00:00\",\"until\":\"23:59\",\"max_offers_per_hour\":20,\"max_open_offers\":10,\"max_pay_cents\":500}', 'lower the pay limit')"));
    await replan(); await drainReplan("worker.k"); expect(await offers()).toBe(0);                                        // viable, but needs more pay than the limit
    const [last] = await sql<{ r: { needsPerson: { reason: string }[] } }>("select result r from public.replan_requests where status = 'done' order by completed_at desc limit 1");
    expect(last!.r.needsPerson[0]?.reason, JSON.stringify(last)).toContain("a person must offer it");

    await as(U.hq)((q) => q("select public.set_dispatch_limits('{\"from\":\"00:00\",\"until\":\"23:59\",\"max_offers_per_hour\":20,\"max_open_offers\":1,\"max_pay_cents\":20000}', 'one at a time')"));
    await replan(); await drainReplan("worker.k"); expect(await offers()).toBe(1);
    for (let i = 0; i < 2; i++) await bookReady(ORG.pearl, U.pearl, uniq("K"), [29.475, -98.49]);                  // and another pair, for a second courier
    await replan(); await drainReplan("worker.k"); expect(await offers()).toBe(1);                                        // the limit of one open offer holds it
    await as(U.ops)((q) => q("select public.set_switch('automatic_dispatch', false, 'stop it now')"));
    await as(U.hq)((q) => q("select public.set_dispatch_limits('{\"from\":\"00:00\",\"until\":\"23:59\",\"max_offers_per_hour\":20,\"max_open_offers\":10,\"max_pay_cents\":20000}', 'wide again')"));
    await replan(); await drainReplan("worker.k"); expect(await offers()).toBe(1);                                        // off again
    await flip("automatic_dispatch", true); await replan(); await drainReplan("worker.k"); expect(await offers(), JSON.stringify(await sql("select result from public.replan_requests where status = 'done' order by completed_at desc limit 1"))).toBe(2);   // so it was the limit, then the switch, that held the second one
  }, 60_000);
});
