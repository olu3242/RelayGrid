import { describe, it, expect } from "vitest";
import { withFlash } from "../../src/lib/flash";

describe("withFlash", () => {
  it("adds the flash param to a bare path", () => expect(withFlash("/app/ops", "ok", "Done.")).toBe("/app/ops?ok=Done."));
  it("appends to an existing query", () => expect(withFlash("/?zip=78210", "ok", "a b")).toBe("/?zip=78210&ok=a%20b"));
  it("keeps the fragment after the query so the server receives the param", () => {
    expect(withFlash("/?zip=78210#coverage", "error", "x")).toBe("/?zip=78210&error=x#coverage");
    expect(withFlash("/#interest", "ok", "y")).toBe("/?ok=y#interest");
  });
});
