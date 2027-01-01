/** B99: commercial evidence, one step at a time. The database re-checks order and content; this only decides which questions the form asks. */
export const EVIDENCE_STAGES = ["PROSPECT", "INTERVIEWED", "INTERESTED", "PRICE_ACCEPTED", "PILOT_COMMITTED", "ACTIVE"] as const;
type Field = { name: string; label: string; type?: "date" | "number"; min?: number };
export const EVIDENCE: Record<string, { title: string; fields: Field[] }> = {
  INTERVIEWED: { title: "Interview held", fields: [{ name: "interviewed_on", label: "Date", type: "date" }, { name: "notes", label: "What they said (20+ characters)", min: 20 }] },
  INTERESTED: { title: "Interested", fields: [{ name: "stated_need", label: "The need, in their words", min: 10 }] },
  PRICE_ACCEPTED: { title: "Price accepted", fields: [{ name: "price", label: "Price per delivery ($)", type: "number" }, { name: "accepted_by", label: "Accepted by", min: 2 }, { name: "evidence_ref", label: "Where the proof is kept", min: 3 }] },
  PILOT_COMMITTED: { title: "Commitment signed", fields: [{ name: "signed_ref", label: "Signed document reference", min: 3 }, { name: "committed_by", label: "Signed by", min: 2 }] },
  ACTIVE: { title: "Active merchant", fields: [] },
};
export const nextEvidence = (stage: string): string | null => {
  const i = EVIDENCE_STAGES.indexOf(stage as (typeof EVIDENCE_STAGES)[number]);
  return i < 0 ? null : EVIDENCE_STAGES[i + 1] ?? null;
};

/** The agreement terms that change what a merchant is charged today. Delivery prices come from the pricing policy, not from here. */
export const TERMS = [
  { key: "return_cents", label: "Return they asked for or caused ($)" }, { key: "redelivery_cents", label: "Redelivery they asked for or caused ($)" },
  { key: "recipient_unavailable_return_cents", label: "Return when nobody was there ($)" }, { key: "recipient_unavailable_redelivery_cents", label: "Redelivery when nobody was there ($)" },
] as const;
/** Terms this form does not show are carried over; an emptied field removes its term. */
export function mergeTerms(current: Record<string, number>, typed: Record<string, string>): Record<string, number> {
  const out = { ...current };
  for (const { key } of TERMS) {
    const v = (typed[key] ?? "").trim();
    if (v === "") { delete out[key]; continue; }
    const dollars = Number(v);
    if (!Number.isFinite(dollars) || dollars < 0 || dollars > 1000) throw new Error("Enter each charge in dollars, from 0 to 1,000.");
    out[key] = Math.round(dollars * 100);
  }
  return out;
}
