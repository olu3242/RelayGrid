import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import pg from "pg";
import { closePool, type Q } from "@/server/db";
import { reportFeed } from "@/server/report-feed";
import { onTime, margin, perHour, netPerHour, total, type Day } from "@/domains/reporting/insights";
import { TABLES, type TableName } from "@/domains/reporting/model";
import { as, deliverOne, ORG, svc, U, uniq } from "./_flows";

/** The dashboard, the weekly report and the feed for Power BI, after one real delivery: they must agree, and the feed must not name a person. */
let key = "", order = "";
const flip = (on: boolean) => as(U.hq)((q: Q) => q("select public.set_switch('report_feed', $1, 'integration test')", [on]));
const get = async (table: string, query = "", auth: string | null = `Basic ${Buffer.from(`report:${key}`).toString("base64")}`, rows?: number) => {
  const r = await reportFeed(new NextRequest(`http://local/api/reports/${table}${query}`, { headers: { ...(auth ? { authorization: auth } : {}), "x-forwarded-for": "203.0.113.77" } }), table, rows);
  return { http: r.status, headers: r.headers, ...(await r.json() as { rows: Record<string, unknown>[]; next: number | null; error?: string }) };
};
beforeAll(async () => {
  order = (await deliverOne(ORG.alamo, U.alamo, uniq("REP"))).id; await flip(true);
  key = (await as(U.hq)((q) => q<{ k: string }>("select public.create_report_key('integration test') k")))[0]!.k;
});
afterAll(async () => { await flip(false); await closePool(); });

describe("reporting", () => {
  it("gives the dashboard the numbers of the weekly report", async () => {
    const weekday = (await svc<{ n: number }>("select extract(isodow from now() at time zone 'America/Chicago')::int n"))[0]!.n;
    const v = (await as(U.fin)((q) => q<{ v: { daily: Day[]; merchants: { delivered: number }[]; zips: { delivered: number }[]; hours: { n: number }[] } }>("select public.insights(7) v")))[0]!.v;
    const w = (await as(U.fin)((q) => q<{ n: Record<string, number | null> }>("select public.week_report((now() at time zone 'America/Chicago')::date)->'numbers' n")))[0]!.n;
    const t = total(v.daily.slice(-weekday)); expect(t.delivered).toBeGreaterThan(0);
    expect({ delivered: t.delivered, with_time: t.timed, failed: t.failed, routes: t.routes, revenue_cents: t.revenue, margin_cents: margin(t), on_time_pct: onTime(t), deliveries_per_hour: perHour(t), courier_net_hour_cents: netPerHour(t) })
      .toEqual(Object.fromEntries(["delivered", "with_time", "failed", "routes", "revenue_cents", "margin_cents", "on_time_pct", "deliveries_per_hour", "courier_net_hour_cents"].map((k) => [k, w[k] === null ? null : Number(w[k])])));
    const now = total(v.daily.slice(7)).delivered; for (const part of [v.merchants.map((m) => m.delivered), v.zips.map((z) => z.delivered), v.hours.map((h) => h.n)]) expect(part.reduce((a, b) => a + b, 0)).toBe(now);
  });
  it("serves every table with exactly the columns that the Power BI query types", async () => {
    for (const t of Object.keys(TABLES) as TableName[]) {
      const r = await get(t); expect(r.http).toBe(200); expect(r.headers.get("cache-control")).toBe("no-store"); expect(r.rows.length).toBeGreaterThan(0);
      for (const row of r.rows) expect(Object.keys(row).sort()).toEqual(Object.keys(TABLES[t].columns).sort());
    }
    const d = (await get("deliveries")).rows, mine = d.find((x) => x.delivery_id === order)!;
    expect(mine).toMatchObject({ outcome: "delivered", merchant_id: ORG.alamo, dropoff_zip: "78209" });
    expect((await get("couriers")).rows.map((c) => c.courier_id)).toContain(mine.courier_id); expect((await get("routes")).rows.map((r) => r.route_id)).toContain(mine.route_id);
    const everything = JSON.stringify(await Promise.all(Object.keys(TABLES).map((t) => get(t))));
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL }); await admin.connect();           // sees the sign-in emails too
    const people = (await admin.query<{ s: string }>("select distinct s from (select recipient_name s from public.delivery_orders union all select recipient_phone from public.delivery_orders union all select dropoff_address from public.delivery_orders union all select email from auth.users union all select user_id::text from public.courier_profiles) x where length(s) > 3")).rows; await admin.end();
    expect(people.length).toBeGreaterThan(3); for (const { s } of people) expect(everything).not.toContain(s);
  });
  it("pages without a gap or a repeat", async () => {
    const all = (await get("dates", "?from=2027-01-01&to=2027-01-07")).rows, seen: unknown[] = [];
    for (let page: number | null = 1; page; ) { const r: Awaited<ReturnType<typeof get>> = await get("dates", `?from=2027-01-01&to=2027-01-07&page=${page}`, undefined, 3); seen.push(...r.rows); page = r.next; }
    expect(all).toHaveLength(7); expect(seen).toEqual(all);
  });
  it("refuses a wrong key, table or day, and everything once the switch is off", async () => {
    const no = await get("deliveries", "", null); expect(no.http).toBe(401); expect(no.headers.get("www-authenticate")).toContain("Basic");
    expect((await get("deliveries", "", `Bearer rgr_${"0".repeat(48)}`)).http).toBe(401);
    expect((await get("profiles")).http).toBe(404); expect((await get("toString")).http).toBe(404);
    expect((await get("dates", "?from=yesterday")).http).toBe(422); expect((await get("dates", "?from=2027-02-01&to=2027-01-01")).http).toBe(422);
    await flip(false); expect((await get("deliveries")).http).toBe(401); await flip(true); expect((await get("deliveries")).http).toBe(200);
  });
});
