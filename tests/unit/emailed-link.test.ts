import { describe, expect, it } from "vitest";
import { readLink } from "@/app/auth/confirm/link";

describe("emailed one-time links", () => {
  const h = "a1".repeat(28);
  it("accepts the three purposes we send", () => { for (const type of ["signup", "invite", "recovery"]) expect(readLink(h, type)).toEqual({ hash: h, type }); });
  it("refuses anything else", () => {
    for (const [hash, type] of [[h, "email_change"], [h, "constructor"], [h, undefined], [undefined, "signup"], [[h, h], "signup"], ["short", "signup"], [`${h}&x=1`, "signup"], ["a".repeat(201), "signup"]]) expect(readLink(hash, type)).toBeNull();
  });
});
