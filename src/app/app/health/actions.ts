"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

export async function acknowledge(f: FormData) {
  return act("/app/health", async () => {
    await asUser((q) => q("select public.acknowledge_alert($1, $2)", [str(f, "id"), str(f, "note")]));
    return "Alert acknowledged (audited). It resolves automatically when the condition clears.";
  });
}
export async function requeue(f: FormData) {
  return act("/app/health", async () => {
    await asUser((q) => q("select public.requeue_dead_letter($1, $2)", [str(f, "id"), str(f, "reason")]));
    return `Event ${str(f, "id")} requeued (audited).`;
  });
}
export async function setRetentionSweep(f: FormData) {
  return act("/app/health", async () => {
    const enable = str(f, "enabled") === "true";
    await asUser((q) => q("select public.set_evidence_retention_sweep($1, $2)", [enable, str(f, "reason")]));
    return enable ? "Retention purge enabled (audited). The next worker sweep deletes expired evidence." : "Retention purge disabled (audited). Sweeps continue as dry runs only.";
  });
}
