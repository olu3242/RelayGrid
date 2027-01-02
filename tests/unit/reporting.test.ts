import { describe, expect, it } from "vitest";
import { margin, marginPct, netPerHour, onTime, perHour, points, ticks, total, type Day } from "@/domains/reporting/insights";
import { MEASURES, powerQuery, RELATIONS, TABLES, type TableName } from "@/domains/reporting/model";
import { keyFrom } from "@/server/report-feed";

const d = (i: number, x: Partial<Day> = {}): Day => ({ day: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10), booked: 0, delivered: 0, failed: 0, timed: 0, on_time: 0, routes: 0, drops: 0, minutes: 0, revenue: 0, pay: 0, variable: 0, net: 0, ...x });

describe("insights", () => {
  it("makes ratios from sums, and says nothing without data", () => {
    const t = total([d(0, { timed: 1, on_time: 1, revenue: 1000, pay: 700, variable: 100, drops: 1, minutes: 60, net: 600 }), d(1, { timed: 9, on_time: 0, revenue: 3000, pay: 2000, variable: 400, drops: 5, minutes: 120, net: 1500 })]);
    expect([onTime(t), margin(t), marginPct(t), perHour(t), netPerHour(t)]).toEqual([10, 800, 20, 2, 700]);   // the mean of the two days would be 50% on time
    const none = total([]); expect([onTime(none), marginPct(none), perHour(none), netPerHour(none)]).toEqual([null, null, null, null]);
  });
  it("groups long periods by seven days counted back from today and loses no day", () => {
    const days = Array.from({ length: 90 }, (_, i) => d(i, { delivered: 1 })), p = points(days);
    expect(p).toHaveLength(13); expect(p.at(-1)).toMatchObject({ delivered: 7, from: days[83]!.day, to: days[89]!.day }); expect(p[0]!.delivered).toBe(6); expect(p.reduce((s, x) => s + x.delivered, 0)).toBe(90);
    expect(points(days.slice(0, 28))).toHaveLength(28);
  });
  it("gives an axis round steps that reach the highest value", () => {
    expect(ticks(7)).toEqual([0, 2, 4, 6, 8]); expect(ticks(4)).toEqual([0, 1, 2, 3, 4]); expect(ticks(0)).toEqual([0, 1]);
    for (const m of [1, 3, 99, 101, 12345, 1e6]) { const t = ticks(m); expect(t.at(-1)!).toBeGreaterThanOrEqual(m); expect(t.length).toBeLessThanOrEqual(6); }
  });
});

describe("Power BI", () => {
  const key = `rgr_${"a1".repeat(24)}`, basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;
  it("takes the key as a password or a bearer, and nothing else", () => {
    expect(keyFrom(basic(`report:${key}`))).toBe(key); expect(keyFrom(basic(`:${key}`))).toBe(key); expect(keyFrom(`Bearer ${key}`)).toBe(key);
    for (const bad of [null, "", key, basic(key.slice(0, -1)), basic(`${key}:x`), `Bearer rgk_${"a1".repeat(24)}`, "Basic ???", `Bearer ${key}0`]) expect(keyFrom(bad)).toBeNull();
  });
  it("writes a query whose address is a fixed text and which never holds a key", () => {
    for (const t of Object.keys(TABLES) as TableName[]) {
      const m = powerQuery(t, "https://app.test");
      expect(m).toContain(`Web.Contents("https://app.test", [RelativePath = "api/reports/${t}"`); expect(m).not.toMatch(/rgr_|password|authorization/i);
      for (const c of Object.keys(TABLES[t].columns)) expect(m).toContain(`{"${c}", `);
      for (const [a, b] of ["()", "[]", "{}"].map((x) => [...x])) expect(m.split(a!).length).toBe(m.split(b!).length);
    }
  });
  it("joins and measures only columns that exist", () => {
    const made: Record<string, string[]> = { deliveries: ["booked_on", "delivered_on"], routes: ["completed_on"] };
    for (const [, t, c] of [...RELATIONS.flat().join(" "), " ", MEASURES].join("").matchAll(/(\w+)\[(\w+)\]/g)) expect([...Object.keys(TABLES[t as TableName].columns), ...(made[t!] ?? [])], `${t}[${c}]`).toContain(c);
  });
});
