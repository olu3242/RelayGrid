"use server";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { carryOut } from "@/server/services/agent-actions";
import { runEvaluation } from "@/server/services/ai-evaluation";
import { checkPhotos } from "@/server/services/photo-check";

const P = "/app/agents", OPS = ["owner", "admin", "dispatcher"];

export async function setBudget(f: FormData) {
  return act(P, async () => {
    const dollars = num(f, "dollars");
    if (!dollars || !Number.isInteger(dollars) || dollars < 5 || dollars > 1000) throw new Error("Enter a whole amount from $5 to $1,000.");
    await asUser((q) => q("select public.set_inference_budget(current_date, $1)", [dollars * 100])).catch((e: { code?: string }) => { throw e.code === "23514" ? new Error("More than that is already used this month. To stop AI now, press Stop all AI.") : e; });
    return `This month’s AI budget is $${dollars}.`;
  });
}

export async function runTest() {
  return act(P, async () => {
    const r = await runEvaluation(await requirePlatformRole(["owner", "admin"]));
    return `${r.passed} of ${r.cases} right. ${r.ok ? "The AI may be used: choose the features in Settings." : "That is not enough. No AI feature starts with this model."}`;
  });
}

/** Yes runs the normal service as this person; no is kept with their name. */
export async function decide(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS), id = str(f, "id");
    if (str(f, "decision") === "yes") return withService(actor, (q) => carryOut(q, id));
    await asUser((q) => q("select public.finish_agent_action($1, 'rejected', null)", [id]));
    return "Turned down.";
  });
}

export async function decidePhoto(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.decide_photo_check($1, $2)", [str(f, "id"), str(f, "decision")])); return str(f, "decision") === "fine" ? "Marked as fine." : "Marked as a problem. Open the order to act on it."; });
}

export async function checkNow() {
  return act(P, async () => {
    await requirePlatformRole(OPS);
    const r = await checkPhotos(10);
    return r.checked ? `${r.checked} photo(s) checked, ${r.flagged} to look at.` : "No new photos to check.";
  });
}

/** Operations and head office may stop it; only head office turns it on again, in Settings. */
export async function stopAi() {
  return act(P, async () => { await asUser((q) => q("select public.set_switch('ai_model', false, 'stopped on the Agents page')")); return "All AI is stopped. Everything else goes on. Head office can turn it on again in Settings."; });
}
