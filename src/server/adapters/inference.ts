import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { CAPABILITIES, type AgentBrain, type AgentProposal } from "@/domains/agents/runtime";

/**
 * B30 provider-neutral inference. Off by default: a model is called only when INFERENCE_PROVIDER, its credential,
 * INFERENCE_MODEL and per-token prices are configured, the DB setting inference_mode = enabled, and the monthly budget
 * reserve succeeds. Anything else (or any failure: timeout, refusal, invalid output) yields the deterministic brain's
 * proposal, recorded as mode=deterministic_fallback with the reason. Agents still only PROPOSE.
 */
export interface InferenceRequest { system: string; prompt: string; maxTokens: number; timeoutMs: number }
export interface InferenceResult { text: string; inputTokens: number; outputTokens: number; costCents: number; stop: string }
export interface InferenceProvider { readonly id: string; estimateMaxCostCents(r: InferenceRequest): number; complete(r: InferenceRequest): Promise<InferenceResult> }

export class InferenceFailure extends Error { constructor(public reason: string, message: string) { super(message); } }

type MessagesClient = Pick<Anthropic, "messages">;
export interface TokenPrices { inputUsdPerMTok: number; outputUsdPerMTok: number }

export const costCents = (p: TokenPrices, inTok: number, outTok: number) => Math.ceil(((inTok * p.inputUsdPerMTok + outTok * p.outputUsdPerMTok) / 1_000_000) * 100);

export function inferenceFailure(e: unknown): InferenceFailure {
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new InferenceFailure("timeout", "model call timed out");
  if (e instanceof Anthropic.RateLimitError) return new InferenceFailure("rate_limited", "provider rate limit");
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new InferenceFailure("auth", "provider rejected credentials");
  if (e instanceof Anthropic.APIConnectionError) return new InferenceFailure("unreachable", "provider could not be reached");
  if (e instanceof Anthropic.APIError) return new InferenceFailure("provider_error", `provider error ${e.status ?? ""}`.trim());
  return new InferenceFailure("unknown", e instanceof Error ? e.message : String(e));
}

export class AnthropicInference implements InferenceProvider {
  readonly id: string;
  constructor(private client: MessagesClient, private model: string, private prices: TokenPrices) { this.id = `anthropic:${model}`; }
  private cents(inTok: number, outTok: number) { return costCents(this.prices, inTok, outTok); }
  estimateMaxCostCents(r: InferenceRequest) { return this.cents(Math.ceil((r.system.length + r.prompt.length) / 3), r.maxTokens); }
  async complete(r: InferenceRequest): Promise<InferenceResult> {
    try {
      const res = await this.client.messages.create(
        { model: this.model, max_tokens: r.maxTokens, system: r.system, messages: [{ role: "user", content: r.prompt }] },
        { timeout: r.timeoutMs, maxRetries: 0 });
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      return { text, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens,
        costCents: this.cents(res.usage.input_tokens, res.usage.output_tokens), stop: res.stop_reason ?? "unknown" };
    } catch (e) {
      throw inferenceFailure(e);
    }
  }
}

export type InferenceConfig = { provider: InferenceProvider; timeoutMs: number; maxTokens: number } | { provider: null; reason: string };

/** What a model call needs, in the order it is checked. Names only: shown on the Agents page and next to the switches. */
export const INFERENCE_ENV = ["INFERENCE_PROVIDER", "INFERENCE_MODEL", "INFERENCE_INPUT_USD_PER_MTOK", "INFERENCE_OUTPUT_USD_PER_MTOK", "ANTHROPIC_API_KEY"] as const;
export type ModelConfig = { client: Anthropic; model: string; prices: TokenPrices } | { client: null; reason: string };

/** Fails closed: any missing piece -> no model, with the reason that will be recorded or shown. */
export function modelFromEnv(env: Record<string, string | undefined> = process.env, client?: MessagesClient): ModelConfig {
  const no = (reason: string) => ({ client: null, reason });
  if ((env.INFERENCE_PROVIDER ?? "none") === "none") return no("inference provider not configured (disabled by default)");
  if (env.INFERENCE_PROVIDER !== "anthropic") return no(`unsupported inference provider ${env.INFERENCE_PROVIDER}`);
  if (!env.INFERENCE_MODEL) return no("INFERENCE_MODEL not set");
  const inP = Number(env.INFERENCE_INPUT_USD_PER_MTOK), outP = Number(env.INFERENCE_OUTPUT_USD_PER_MTOK);
  if (!(inP > 0 && outP > 0)) return no("token prices not configured: spend cannot be bounded");
  if (!client && !env.ANTHROPIC_API_KEY) return no("provider credential missing");
  return { client: (client as Anthropic | undefined) ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }), model: env.INFERENCE_MODEL, prices: { inputUsdPerMTok: inP, outputUsdPerMTok: outP } };
}

export function inferenceFromEnv(env: Record<string, string | undefined> = process.env, client?: MessagesClient): InferenceConfig {
  const m = modelFromEnv(env, client);
  if (!m.client) return { provider: null, reason: m.reason };
  return { provider: new AnthropicInference(m.client, m.model, m.prices), timeoutMs: Number(env.INFERENCE_TIMEOUT_MS ?? 8000), maxTokens: Number(env.INFERENCE_MAX_TOKENS ?? 1024) };
}

const ModelProposal = z.object({
  action: z.string().min(1).max(80), capability: z.enum(CAPABILITIES), payload: z.unknown(),
  confidence: z.number().min(0).max(1), evidence: z.array(z.string().max(500)).min(1).max(50),
});

export function parseModelProposal(text: string): AgentProposal | null {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const r = ModelProposal.safeParse(JSON.parse(text.slice(start, end + 1)));
    return r.success ? { ...r.data, estimatedCostCents: 0 } : null;
  } catch { return null; }
}

export interface RunMeta { mode: "simulated" | "live_model" | "deterministic_fallback"; fallbackReason?: string; instructionVersion?: string; costCents: number }

/**
 * Wrap a deterministic brain with an optional model call. The returned meta is filled in when the brain runs and is
 * read by the recorder. Budget is reserved for the worst case BEFORE calling; actual cost is reported on the proposal.
 */
export function governedBrain(fallback: AgentBrain, cfg: InferenceConfig, instructions: { version: string; text: string } | null,
  reserve: (cents: number) => Promise<boolean>, settle: (reserved: number, actual: number) => Promise<unknown> = async () => {}): { brain: AgentBrain; meta: RunMeta } {
  const meta: RunMeta = { mode: "simulated", costCents: 0, instructionVersion: instructions?.version };
  const fall = async (reason: string, def: Parameters<AgentBrain>[0], ctx: Parameters<AgentBrain>[1]) => {
    meta.mode = "deterministic_fallback"; meta.fallbackReason = reason;
    return fallback(def, ctx);
  };
  const brain: AgentBrain = async (def, ctx) => {
    if (!cfg.provider) return fall(cfg.reason, def, ctx);
    if (!instructions) return fall("no active instruction version", def, ctx);
    const req: InferenceRequest = { system: `${instructions.text}\nRespond with one JSON object: {action, capability, payload, confidence, evidence[]}.`,
      prompt: JSON.stringify({ trigger: ctx.trigger, organizationId: ctx.organizationId, input: ctx.input }), maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs };
    const est = cfg.provider.estimateMaxCostCents(req);
    if (est > def.maxCostCents) return fall(`worst-case cost ${est}c exceeds agent limit ${def.maxCostCents}c`, def, ctx);
    if (!(await reserve(est))) return fall("inference disabled or monthly budget exhausted", def, ctx);
    try {
      const out = await cfg.provider.complete(req);
      meta.costCents = out.costCents;
      await settle(est, out.costCents);
      if (out.stop === "refusal") return fall("model declined the request", def, ctx);
      const p = parseModelProposal(out.text);
      if (!p) return fall("model output failed schema validation", def, ctx);
      meta.mode = "live_model";
      return { ...p, estimatedCostCents: out.costCents };
    } catch (e) {
      return fall(e instanceof InferenceFailure ? `${e.reason}: ${e.message}` : "model call failed", def, ctx);
    }
  };
  return { brain, meta };
}
