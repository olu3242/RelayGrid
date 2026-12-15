import { describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicInference, governedBrain, inferenceFromEnv, parseModelProposal } from "@/server/adapters/inference";
import { runAgent, type AgentDefinition } from "@/domains/agents/runtime";
import { AGENTS, SIMULATED_BRAINS } from "@/domains/agents/registry";

// Synthetic client: no network, no charges. Shapes follow the Messages API response (content blocks + usage).
const fakeClient = (impl: () => Promise<unknown>) => ({ messages: { create: impl } }) as unknown as Pick<Anthropic, "messages">;
const reply = (text: string, stop = "end_turn") => async () => ({ content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 400, output_tokens: 120 } });
const ENV = { INFERENCE_PROVIDER: "anthropic", INFERENCE_MODEL: "test-model", INFERENCE_INPUT_USD_PER_MTOK: "4", INFERENCE_OUTPUT_USD_PER_MTOK: "20", INFERENCE_MAX_TOKENS: "200" };
const clara = AGENTS.find((a) => a.code === "CLARA")!;
const ctx = { organizationId: null, trigger: "exception.opened", input: { kind: "incorrect_address", orderRef: "ab12" }, now: new Date() };
const ins = { version: "v1", text: "Draft short factual delivery updates; never promise refunds." };
const allow = async () => true;

async function run(def: AgentDefinition, cfg: ReturnType<typeof inferenceFromEnv>, reserve = allow) {
  const { brain, meta } = governedBrain(SIMULATED_BRAINS[def.code]!, cfg, ins, reserve);
  const rec = await runAgent(def, ctx, brain, { isKilled: () => false, record: () => {}, mode: "simulated" });
  return { rec, meta };
}

describe("B30 inference configuration fails closed", () => {
  it("is disabled by default and states why", () => {
    expect(inferenceFromEnv({})).toEqual({ provider: null, reason: expect.stringContaining("disabled by default") });
    expect(inferenceFromEnv({ ...ENV, INFERENCE_MODEL: "" })).toMatchObject({ provider: null, reason: "INFERENCE_MODEL not set" });
    expect(inferenceFromEnv({ ...ENV, INFERENCE_OUTPUT_USD_PER_MTOK: "" })).toMatchObject({ provider: null, reason: expect.stringContaining("cannot be bounded") });
    expect(inferenceFromEnv(ENV)).toMatchObject({ provider: null, reason: "provider credential missing" });
    expect(inferenceFromEnv(ENV, fakeClient(reply("{}"))).provider).not.toBeNull();
  });
});

describe("B30 governed brain", () => {
  it("falls back deterministically when inference is disabled", async () => {
    const { rec, meta } = await run(clara, inferenceFromEnv({}));
    expect(rec.status).toBe("proposed"); expect(meta.mode).toBe("deterministic_fallback"); expect(meta.fallbackReason).toMatch(/disabled/);
  });
  it("uses a schema-valid model proposal and reports actual cost", async () => {
    const out = JSON.stringify({ action: "message.draft", capability: "propose.message_draft", payload: { body: "We are fixing the address." }, confidence: 0.9, evidence: ["exception kind incorrect_address"] });
    const { rec, meta } = await run(clara, inferenceFromEnv(ENV, fakeClient(reply(`Here you go: ${out}`))));
    expect(meta.mode).toBe("live_model"); expect(rec.status).toBe("proposed");
    expect(meta.costCents).toBe(Math.ceil(((400 * 4 + 120 * 20) / 1e6) * 100));
  });
  it("invalid output, refusal, timeout and budget refusal all fall back with a reason", async () => {
    expect((await run(clara, inferenceFromEnv(ENV, fakeClient(reply("not json"))))).meta.fallbackReason).toMatch(/schema validation/);
    expect((await run(clara, inferenceFromEnv(ENV, fakeClient(reply("{}", "refusal"))))).meta.fallbackReason).toMatch(/declined/);
    const timeout = fakeClient(async () => { throw new Anthropic.APIConnectionTimeoutError(); });
    expect((await run(clara, inferenceFromEnv(ENV, timeout))).meta.fallbackReason).toMatch(/^timeout/);
    let called = false;
    const spy = fakeClient(async () => { called = true; return reply("{}")(); });
    expect((await run(clara, inferenceFromEnv(ENV, spy), async () => false)).meta.fallbackReason).toMatch(/budget/);
    expect(called).toBe(false); // no reservation -> no call -> no charge
  });
  it("never calls the model when its worst case exceeds the agent's cost limit", async () => {
    let called = false;
    const spy = fakeClient(async () => { called = true; return reply("{}")(); });
    const { meta } = await run({ ...clara, maxCostCents: 0 }, inferenceFromEnv({ ...ENV, INFERENCE_MAX_TOKENS: "100000" }, spy));
    expect(meta.fallbackReason).toMatch(/exceeds agent limit/); expect(called).toBe(false);
  });
  it("a model-proposed forbidden action is still denied by the runtime", async () => {
    const evil = JSON.stringify({ action: "payout.execute", capability: "propose.message_draft", payload: {}, confidence: 0.99, evidence: ["model said so"] });
    const { rec } = await run(clara, inferenceFromEnv(ENV, fakeClient(reply(evil))));
    expect(rec.status).toBe("denied"); expect(rec.denialReason).toMatch(/forbidden/);
  });
  it("parses only well-formed proposals", () => {
    expect(parseModelProposal('{"action":"x","capability":"read.orders","payload":1,"confidence":2,"evidence":["e"]}')).toBeNull();
    expect(parseModelProposal('{"action":"x","capability":"not.a.cap","payload":1,"confidence":0.5,"evidence":["e"]}')).toBeNull();
  });
  it("adapter maps provider errors to typed failures", async () => {
    const p = new AnthropicInference(fakeClient(async () => { throw new Anthropic.APIConnectionTimeoutError(); }), "test-model", { inputUsdPerMTok: 1, outputUsdPerMTok: 1 });
    await expect(p.complete({ system: "s", prompt: "p", maxTokens: 10, timeoutMs: 10 })).rejects.toMatchObject({ reason: "timeout" });
  });
});

