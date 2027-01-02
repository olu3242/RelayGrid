import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MARK } from "@/lib/brand";

it("the browser icon carries the same mark as the logo", () => expect(readFileSync("src/app/icon.svg", "utf8")).toContain(MARK));
