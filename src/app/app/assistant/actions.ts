"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { platformRole } from "@/server/guards";
import { answer } from "@/server/services/assistant";

const P = "/app/assistant";

export async function ask(f: FormData) {
  return act(`${P}#latest`, async () => {
    const who = await platformRole();
    await answer((fn) => asUser((q) => fn(q)), who, { ready: str(f, "ready"), question: str(f, "question") });
    return "Answered.";
  });
}

export async function clear() {
  return act(P, async () => { await asUser((q) => q("select public.clear_assistant()")); return "Your conversation is deleted."; });
}
