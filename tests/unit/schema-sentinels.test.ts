import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { migrationFiles, SCHEMA_SENTINELS } from "@/server/services/health";

// Readiness can only notice a database behind this build if the newest migration is represented in the sentinel list.
it("the newest migration that creates something is covered by a readiness sentinel", () => {
  const created = migrationFiles().map((f) => ({ f, names: [...readFileSync(`supabase/migrations/${f}`, "utf8")
    .matchAll(/^create (?:table|view|function) (?:if not exists )?((?:public|app_private)\.[a-z0-9_]+)/gm)].map((m) => m[1]!) }));
  const newest = created.filter((c) => c.names.length).at(-1)!;
  expect(newest.names.some((n) => SCHEMA_SENTINELS.includes(n)), `add an object from ${newest.f} to SCHEMA_SENTINELS`).toBe(true);
  const all = new Set(created.flatMap((c) => c.names));
  expect(SCHEMA_SENTINELS.filter((s) => !all.has(s))).toEqual([]);
});
