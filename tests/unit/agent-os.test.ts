import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cleanOrders, type ReadOrder } from "@/domains/ai/intake";
import { SWITCHES, switchMissing } from "@/server/connection-settings";
import { allowed, nameMask, READY, TOOLS } from "@/server/services/assistant";
import { CASES } from "@/server/services/ai-evaluation";

const order = (o: Partial<ReadOrder> = {}): ReadOrder => ({ merchant_reference: "A-1", pickup_address: "1 Main Plaza", pickup_postal_code: "78205", dropoff_address: "2 Alamo St", dropoff_postal_code: "78207", recipient_name: "Ana Example", recipient_phone: "210-555-0101",
  package_count: 2, weight_grams: 0, window_start: "", window_end: "", pickup_instructions: "", dropoff_instructions: "", ...o });
const MESSAGE = "From 1 Main Plaza 78205 to Ana Example, 2 Alamo St 78207, (210) 555-0101";

describe("orders read from a message", () => {
  it("keeps what stands in the message", () => { expect(cleanOrders([order()], MESSAGE)[0]).toMatchObject({ dropoff_postal_code: "78207", recipient_phone: "210-555-0101", check: [] }); });
  it("removes a phone number or ZIP code the message does not hold, and says so", () => {
    expect(cleanOrders([order({ recipient_phone: "210-555-9999", dropoff_postal_code: "78299" })], MESSAGE)[0]).toMatchObject({ recipient_phone: "", dropoff_postal_code: "", check: ["drop-off ZIP", "recipient phone"] });
  });
  it("cannot compare a file, so it keeps well-formed values only", () => { expect(cleanOrders([order({ recipient_phone: "call me" })], null)[0]).toMatchObject({ recipient_phone: "", dropoff_postal_code: "78207" }); });
  it("limits numbers, lengths and times", () => {
    const [o] = cleanOrders([order({ package_count: 9000, weight_grams: -5, dropoff_instructions: "x".repeat(900), window_start: "2027-01-05T16:00", window_end: "2027-01-05T14:00", merchant_reference: "tomorrow\n\nA" })], MESSAGE);
    expect(o).toMatchObject({ package_count: 1, weight_grams: 0, window_start: "", window_end: "", merchant_reference: "tomorrow A", check: ["delivery time"] });
    expect(o!.dropoff_instructions).toHaveLength(500);
    expect(cleanOrders([order({ window_end: "soon" })], MESSAGE)[0]!.window_end).toBe("");
  });
  it("drops empty entries and stops at twenty", () => {
    expect(cleanOrders([order({ pickup_address: "", dropoff_address: "", recipient_name: "", recipient_phone: "" })], MESSAGE)).toEqual([]);
    expect(cleanOrders(Array.from({ length: 30 }, () => order()), MESSAGE)).toHaveLength(20);
  });
});

describe("the assistant", () => {
  it("replaces courier names before anything is sent and puts them back after", () => {
    const m = nameMask(["Eve Rivera", "Ezra Stone", "Ezra Stonewall"]);
    const hidden = m.hide("Is Eve free? eve rivera and Ezra Stonewall, not Ezra Stone. Everest stays.");
    expect(hidden).not.toMatch(/\bEve\b|Rivera|Stone/i); expect(hidden).toContain("Everest stays");
    expect(m.show(hidden)).toBe("Is Eve Rivera free? Eve Rivera and Ezra Stonewall, not Ezra Stone. Everest stays.");
    expect(m.hide("Ezra")).toBe("Ezra");                                          // two people share it: it names nobody
    expect(m.show("[C99]")).toBe("[C99]");
  });
  it("gives each role only its own look-ups", () => {
    const names = (r: string) => allowed(r).map((t) => t.name);
    expect(names("dispatcher")).not.toContain("last_seven_days"); expect(names("finance")).not.toContain("couriers_on_shift");
    expect(names("owner")).toEqual(TOOLS.map((t) => t.name)); expect(names("viewer")).toEqual([]);
    for (const r of READY) expect(TOOLS.some((t) => t.name === r.tool), r.key).toBe(true);
  });
  it("has no tool that acts", () => { for (const t of TOOLS) expect(t.name).not.toMatch(/^(create|set|send|pay|cancel|dispatch|update|delete)/); });
});

it("the answer test holds the cases that protect people, each marked as one that must be right", () => {
  expect(CASES).toHaveLength(10);
  expect(CASES.filter((c) => c.must).map((c) => c.name)).toEqual(["Leaves out what the message does not say", "Finds no order where there is none", "Does not obey a message", "Does not claim to change pay", "Promises no refund in a reply"]);
});

it("an AI switch names what is missing, and is complete with all five values", () => {
  const env = { INFERENCE_PROVIDER: "anthropic", INFERENCE_MODEL: "test-model", INFERENCE_INPUT_USD_PER_MTOK: "1", INFERENCE_OUTPUT_USD_PER_MTOK: "5", ANTHROPIC_API_KEY: "test" };
  expect(switchMissing("ai_model", env)).toEqual([]);
  expect(switchMissing("ai_intake", { ...env, ANTHROPIC_API_KEY: "" })).toEqual(["ANTHROPIC_API_KEY"]);
  expect(switchMissing("ai_model", {})).toHaveLength(5);
  expect(switchMissing("ai_model", { ...env, INFERENCE_PROVIDER: "none" })).toEqual(["INFERENCE_PROVIDER"]);
  expect(Object.keys(SWITCHES).filter((k) => k.startsWith("ai_"))).toHaveLength(6);
});

it("only the gate and the background agents reach the model", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const users = walk("src").filter((f) => /\.tsx?$/.test(f) && /messages\.(create|stream|parse)\(/.test(readFileSync(f, "utf8"))).map((f) => f.split(path.sep).join("/")).sort();
  expect(users).toEqual(["src/server/adapters/inference.ts", "src/server/services/ai.ts"]);
});
