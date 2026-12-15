"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

/** B65: requeue every dead-lettered event of one workflow instance through public.requeue_dead_letter (owner/admin, aal2, audited). */
export async function requeueWorkflow(f: FormData) {
  return act("/app/workflows", async () => {
    const [r] = await asUser((q) => q<{ n: number }>("select public.workflow_requeue($1, $2) n", [str(f, "id"), str(f, "reason")]));
    return `${r?.n ?? 0} dead-lettered event(s) requeued (audited). The workflow resumes when the worker consumes them.`;
  });
}
