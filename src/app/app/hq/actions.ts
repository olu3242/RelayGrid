"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/hq";

// B68: the database checks that the caller holds one of the item's recovery roles (or is its assignee) and audits the action
export async function acknowledgeIntervention(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.acknowledge_intervention($1, $2)", [str(f, "id"), str(f, "note")]));
    return "Acknowledged and assigned to you.";
  });
}

export async function resolveIntervention(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.resolve_intervention($1, $2)", [str(f, "id"), str(f, "note")]));
    return "Resolved. If the condition still holds, the next refresh opens it again.";
  });
}
