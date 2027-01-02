import { describe, expect, it } from "vitest";
import { progress, type BoardRow } from "@/domains/onboarding/steps";

const now = new Date("2027-01-10T18:00:00Z"), today = "2027-01-10";
const row = (x: Partial<BoardRow>): BoardRow => ({ kind: "person", role: "courier", org: "o", org_name: "HQ", user_id: null, person: null, email: "a@b.test", invitation: "i", link_until: "2027-01-15T00:00:00Z", verification: null, two_step: null, since: "", courier: null, ...x });
const act = (x: Partial<BoardRow>) => progress(row(x), now, today).action;
const joined = { user_id: "u", person: "Dana", invitation: null, link_until: null };
const c = (x: object) => ({ ...joined, courier: { status: "onboarding", documents: "verified", insurance: "verified", expires: "2027-06-01", screening: null, ...x } });

describe("onboarding steps", () => {
  it("follows a courier from link to active", () => {
    expect(act({})).toBe("link");
    expect(act(joined)).toBe("wait");
    expect(act(c({ documents: "unverified" }))).toBe("review");
    expect(act(c({ insurance: "rejected" }))).toBe("review");
    expect(act(c({}))).toBe("activate");
    expect(progress(row(c({})), now, today).steps.map((s) => s.done)).toEqual([true, true, true, true, false]);
  });
  it("never offers to activate someone whose documents have run out, and counts the last day as valid", () => {
    expect(act(c({ expires: "2027-01-09" }))).toBe("review");
    expect(act(c({ expires: "2027-01-10" }))).toBe("activate");
    expect(act(c({ status: "active", expires: "2027-01-20" }))).toBe("review");
    expect(progress(row(c({ status: "suspended" })), now, today).next).toContain("suspended");
  });
  it("says when a link has expired or is missing", () => {
    expect(progress(row({ link_until: "2027-01-10T17:59:00Z" }), now, today).next).toContain("expired");
    expect(progress(row({ kind: "merchant", role: "owner", invitation: null, link_until: null }), now, today)).toMatchObject({ action: "link", next: expect.stringContaining("no working link") });
  });
  it("asks for the business check once the owner has joined", () => {
    const shop = { kind: "merchant", role: "owner", verification: "unverified" } as const;
    expect(act(shop)).toBe("link");
    expect(act({ ...shop, person: "Ana", invitation: null, link_until: null })).toBe("check");
  });
  it("waits for two-factor sign-in of HQ staff", () => {
    expect(act({ ...joined, role: "finance", two_step: false })).toBe("wait");
    expect(act({ role: "finance" })).toBe("link");
  });
});
