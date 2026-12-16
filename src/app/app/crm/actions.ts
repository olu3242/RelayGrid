"use server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/crm";

export async function addProspect(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.create_prospect($1)", [JSON.stringify({
      business_name: str(f, "business_name"), contact_name: str(f, "contact_name") || null, contact_email: str(f, "contact_email") || null,
      postal_code: str(f, "postal_code") || null, est_daily_orders: num(f, "est_daily_orders"), category: str(f, "category") || null,
      consent_to_contact: f.get("consent") === "on", source: "manual",
    })]));
    return "Prospect added.";
  });
}

export async function advance(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.advance_prospect($1, $2, $3, $4)", [str(f, "id"), str(f, "stage"), str(f, "note") || null, str(f, "org") || null]));
    return `Moved to ${str(f, "stage").replace("_", " ")}.`;
  });
}

// B67: qualification answers are human; service area and volume are computed by the database
export async function qualify(f: FormData) {
  return act(P, async () => {
    const yes = (k: string) => f.get(k) === "on";
    const [r] = await asUser((q) => q<{ r: { result: string; score: number; reasons: string[] } }>("select public.qualify_prospect($1, $2) r", [str(f, "id"), JSON.stringify({
      decision_maker: yes("decision_maker"), delivery_need: yes("delivery_need"), window_fit: yes("window_fit"), current_method: str(f, "current_method") || null })]));
    return r!.r.result === "qualified" ? `Qualified (score ${r!.r.score}/5).` : `Not qualified: ${r!.r.reasons.join("; ")}.`;
  });
}

export async function closeTask(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.close_prospect_task($1, $2, $3)", [str(f, "id"), str(f, "status"), str(f, "outcome")]));
    return "Task closed.";
  });
}

// B82 (L27): evidence for merchants converted before the evidence gates, entered by owner/admin with its date and source
export async function recordLegacyEvidence(f: FormData) {
  return act(P, async () => {
    const stage = str(f, "stage");
    const ev: Record<string, unknown> = { occurred_on: str(f, "occurred_on"), source_document: str(f, "source_document") };
    for (const k of ["notes", "stated_need", "accepted_by", "signed_ref", "committed_by"]) if (str(f, k)) ev[k] = str(f, k);
    const price = num(f, "price_cents"); if (price !== null) ev.price_cents = price;
    await asUser((q) => q("select public.record_legacy_merchant_evidence($1, $2, $3)", [str(f, "id"), stage, JSON.stringify(ev)]));
    return `${stage.replaceAll("_", " ").toLowerCase()} evidence recorded (legacy, audited).`;
  });
}
