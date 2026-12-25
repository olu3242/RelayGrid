import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { closePool, optional } from "@/server/db";
import { as, U } from "./_flows";

/** A failed optional query must not poison the rest of its transaction (HQ page fallbacks). */
afterEach(() => vi.restoreAllMocks());
afterAll(closePool);

describe("optional queries inside a unit of work", () => {
  it("a bare catch leaves the transaction aborted (why the helper exists)", async () => {
    await expect(as(U.alamo)(async (q) => {
      await q("select 1/0").catch(() => []);
      return q("select 1");
    })).rejects.toThrow(/current transaction is aborted/);
  });

  it("returns the fallback, logs the real cause, and later queries keep the same role and identity", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await as(U.alamo)(async (q) => {
      const value = await optional(q, "test.broken", [{ n: -1 }], (o) => o<{ n: number }>("select 1/0 n"));
      const [who] = await q<{ role: string; uid: string }>("select current_user::text role, auth.uid()::text uid");
      return { value, who };
    });
    expect(r).toEqual({ value: [{ n: -1 }], who: { role: "authenticated", uid: U.alamo } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ query: "test.broken", code: "22012", error: "division by zero" });
  });

  it("undoes only its own work, and keeps work that succeeded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const [v] = await as(U.alamo)(async (q) => {
      await q("select set_config('rg.before', 'kept', true)");
      await optional(q, "test.ok", [], (o) => o("select set_config('rg.ok', 'kept', true)"));
      await optional(q, "test.partial", [], async (o) => { await o("select set_config('rg.before', 'lost', true)"); return o("select 1/0"); });
      return q<{ before: string; ok: string }>("select current_setting('rg.before') as before, current_setting('rg.ok') ok");
    });
    expect(v).toEqual({ before: "kept", ok: "kept" });
  });
});
