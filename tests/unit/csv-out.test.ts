import { describe, expect, it } from "vitest";
import { isoDate, toCsvSafe } from "@/domains/orders/csv-out";

describe("B21 CSV exports", () => {
  it("quotes separators and neutralizes spreadsheet formulas but keeps negative numbers", () => {
    const csv = toCsvSafe([{ memo: '=HYPERLINK("x")', amount: -1874, ref: "a,b" }]);
    expect(csv).toBe(`memo,amount,ref\n"'=HYPERLINK(""x"")",-1874,"a,b"\n`);
  });
  it("uses the given column order and blanks missing values", () => {
    expect(toCsvSafe([{ b: 2, a: 1 }], ["a", "b", "c"])).toBe("a,b,c\n1,2,\n");
  });
  it("accepts only ISO dates", () => {
    expect(isoDate("2026-12-01", "x")).toBe("2026-12-01");
    expect(isoDate("12/01/2026", "x")).toBe("x");
    expect(isoDate(null, "x")).toBe("x");
  });
});
