import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { READINESS_EVIDENCE } from "@/domains/readiness/evidence";

describe("B114 readiness evidence", () => {
  it("covers every readiness item in the migrations, and nothing else", () => {
    const sql = readdirSync("supabase/migrations").map((f) => readFileSync(`supabase/migrations/${f}`, "utf8")).join("\n");
    const codes = [...new Set([...sql.matchAll(/\('(R\d\d)',/g)].map((m) => m[1]!))].sort();
    expect(codes).toHaveLength(70);
    expect(Object.keys(READINESS_EVIDENCE).sort()).toEqual(codes);
  });
  it("names only files that exist, and always says what a person still has to do", () => {
    for (const [code, e] of Object.entries(READINESS_EVIDENCE)) {
      expect(e.proof.filter((p) => !existsSync(p)), code).toEqual([]);
      expect(e.left.length, code).toBeGreaterThan(15);
    }
  });
});
