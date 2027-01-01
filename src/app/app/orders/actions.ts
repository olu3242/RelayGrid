"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { UUID } from "@/domains/orders/search";

const page = (f: FormData) => { const id = str(f, "order"); return UUID.test(id) ? `/app/orders/${id}` : "/app/orders"; };

/** B101: a hold keeps a photo past its retention date. Owner/admin with a privileged session; logged and audited in the database. */
export async function legalHold(f: FormData) {
  return act(page(f), async () => {
    const hold = str(f, "hold") === "1";
    await asUser((q) => q("select public.set_evidence_legal_hold($1, $2, $3)", [str(f, "object"), hold, str(f, "reason")]));
    return hold ? "Photo placed on hold: it is kept until someone releases it." : "Hold released; normal retention applies again.";
  });
}

export async function reviewConflicts(f: FormData) {
  return act(page(f), async () => {
    const n = (await asUser((q) => q<{ n: number }>("select public.review_sync_conflicts($1, $2) n", [str(f, "order"), str(f, "note")])))[0]!.n;
    return `${n} offline update(s) marked as reviewed.`;
  });
}
