import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// Names used by merchants' software stay, so their integration keeps working.
const TECHNICAL = /RelayGrid-(?:Signature|Webhooks)/g;
it("screens and messages use one service name", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join("src", f));
  expect(files.filter((f) => /RelayGrid|Relay<span/.test(readFileSync(f, "utf8").replace(TECHNICAL, "")))).toEqual([]);
});
