import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { costCents, inferenceFailure, modelFromEnv, type InferenceFailure } from "../adapters/inference";
import { withService } from "../db";
import { log } from "../log";

/**
 * The one way the AI features reach a model. Every call passes the gate in the database first (switches, a passed answer test, limits, budget), is recorded there
 * without its content, and gives back what it did not spend. No database transaction is open while the model works.
 */
export type AiFeature = "assistant" | "intake" | "drafts" | "photo_check" | "evaluation";
export interface Ask {
  feature: AiFeature; agent: string; user: string | null; org?: string | null; system: string; messages: Anthropic.MessageParam[]; maxTokens: number; effort: "low" | "medium"; timeoutMs?: number;
  tools?: Anthropic.Tool[]; format?: z.ZodType; attachment?: "image" | "pdf";
}
export interface Answer { content: Anthropic.ContentBlock[]; text: string; stop: string }

/** Said to the person as it is. `gate`: nothing was sent. */
export class AiUnavailable extends Error { constructor(message: string, readonly gate = false) { super(message); } }

const TOKENS = { image: 6_000, pdf: 60_000 } as const;
const SORRY: Record<string, string> = { timeout: "The AI took too long. Try again.", rate_limited: "The AI is busy. Try again in a minute.", auth: "The AI account refused the connection. Check its key.", unreachable: "The AI could not be reached. Try again." };
const STOPPED: Record<string, string> = { refusal: "The AI declined this request.", max_tokens: "The answer became too long. Ask for less at once.", schema_enforcement_failed: "The AI gave an answer we could not use. Try again.",
  model_context_window_exceeded: "That is too much to read at once." };

export async function callModel(a: Ask): Promise<Answer> {
  const cfg = modelFromEnv();
  if (!cfg.client) throw new AiUnavailable("No AI model is connected yet.", true);
  const text = a.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content.map((b) => (b.type === "document" || b.type === "image" ? b.type : b))))).join("");
  const worstInput = Math.ceil(Buffer.byteLength(a.system + text + JSON.stringify(a.tools ?? "")) / 2) + 500 + (a.attachment ? TOKENS[a.attachment] : 0);
  const reserve = costCents(cfg.prices, worstInput, a.maxTokens);
  const [{ r } = { r: {} }] = await withService(a.user, (q) => q<{ r: { id?: string; refused?: string } }>("select public.begin_ai_call($1, $2, $3, $4, $5, $6) r", [a.feature, a.agent, a.user, a.org ?? null, cfg.model, reserve]));
  if (!r.id) throw new AiUnavailable(r.refused ?? "AI is not available.", true);
  const finish = (ok: boolean, reason: string | null, cents: number, i = 0, o = 0) =>
    withService(a.user, (q) => q("select public.finish_ai_call($1, $2, $3, $4, $5, $6)", [r.id, ok, reason, cents, i, o])).catch((e: unknown) => log.error("AI call not settled", { call: r.id, error: (e as Error).message }));

  let res: Anthropic.Message;
  try {
    // A document's size in tokens cannot be told from its bytes, and the provider counts it without charge.
    if (a.attachment === "pdf") {
      const n = await cfg.client.messages.countTokens({ model: cfg.model, system: a.system, messages: a.messages }, { timeout: 20_000, maxRetries: 0 });
      if (n.input_tokens > worstInput) { await finish(false, "document too long", 0); throw new AiUnavailable("That document is too long. Upload only the pages with orders."); }
    }
    res = await cfg.client.messages.create({ model: cfg.model, max_tokens: a.maxTokens, system: a.system, messages: a.messages, ...(a.tools ? { tools: a.tools } : {}),
      output_config: { effort: a.effort, ...(a.format ? { format: zodOutputFormat(a.format) } : {}) } }, { timeout: a.timeoutMs ?? 50_000, maxRetries: 0 });
  } catch (e) {
    if (e instanceof AiUnavailable) throw e;
    const f: InferenceFailure = inferenceFailure(e);
    // After a timeout nobody can say what was charged: the whole reserve counts as spent.
    await finish(false, `${f.reason}: ${f.message}`, f.reason === "timeout" ? reserve : 0);
    throw new AiUnavailable(SORRY[f.reason] ?? "The AI did not answer. Try again.");
  }
  const stop = res.stop_reason ?? "unknown", bad = STOPPED[stop];
  await finish(!bad, bad ? stop : null, costCents(cfg.prices, res.usage.input_tokens, res.usage.output_tokens), res.usage.input_tokens, res.usage.output_tokens);
  if (bad) throw new AiUnavailable(bad);
  return { content: res.content, stop, text: res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim() };
}

/** An answer in a fixed shape, checked again here. */
export async function askFor<S extends z.ZodType>(a: Omit<Ask, "format" | "tools"> & { format: S }): Promise<z.infer<S>> {
  const { text } = await callModel(a);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { raw = undefined; }
  const p = a.format.safeParse(raw);
  if (!p.success) throw new AiUnavailable(STOPPED.schema_enforcement_failed!);
  return p.data as z.infer<S>;
}
