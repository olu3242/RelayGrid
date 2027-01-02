"use server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { merchantFollowup } from "@/server/services/drafts";
import { inviteLink } from "@/server/invite";
import { EVIDENCE, mergeTerms, TERMS } from "@/domains/commercial/evidence";
import { UUID } from "@/domains/orders/search";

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

const at = (f: FormData) => { const id = str(f, "id"); return UUID.test(id) ? `${P}?prospect=${id}#prospect` : P; };

/** B99: what actually happened with a prospect, recorded by a person one step at a time. Order and content are enforced in the database. */
export async function recordEvidence(f: FormData) {
  return act(at(f), async () => {
    const stage = str(f, "stage"), ev: Record<string, unknown> = {};
    if (stage === "DECLINED") ev.reason = str(f, "reason");
    else {
      const step = Object.hasOwn(EVIDENCE, stage) ? EVIDENCE[stage]! : null;
      if (!step) throw new Error("Unknown step.");
      for (const x of step.fields) {
        const v = str(f, x.name);
        if (!v || v.length < (x.min ?? 1)) throw new Error(`Fill in "${x.label}".`);
        if (x.name === "price") ev.price_cents = Math.round(Number(v) * 100); else ev[x.name] = v;
      }
    }
    await asUser((q) => q("select public.record_validation_step($1, $2, $3)", [str(f, "id"), stage, JSON.stringify(ev)]));
    return stage === "DECLINED" ? "Recorded as declined." : `${EVIDENCE[stage]!.title}: recorded.`;
  });
}

/** B99: the prospect's own merchant account, linked to it, so activation can be judged from one record. */
export async function openMerchantAccount(f: FormData) {
  return act(at(f), async () => {
    const [r] = await asUser((q) => q<{ r: { invitation_token: string } }>("select public.create_partner_organization($1, 'merchant', $2, $3) r", [str(f, "name"), str(f, "email"), str(f, "id")]));
    return `Merchant account created (unverified). No email is sent; give the owner this one-time link: ${inviteLink(r!.r.invitation_token)}`;
  });
}

/** B133: a person decides. An approved merchant gets an account, its pickup place and a link for the owner. */
export async function decideApplication(f: FormData) {
  return act(P, async () => {
    const yes = str(f, "decision") === "yes";
    const r = (await asUser((q) => q<{ r: { invitation_token?: string } }>("select public.decide_application($1, $2, $3) r", [str(f, "id"), yes, str(f, "reason")])))[0]!.r;
    return yes ? `Approved. Send the owner this one-time link, good for seven days: ${inviteLink(r.invitation_token!)}` : "Declined. Tell them yourself: no message goes out.";
  });
}

/** B99: a new version of the merchant's agreed charges. Earlier versions and charges already assessed under them stay as they were. */
export async function saveAgreement(f: FormData) {
  const org = str(f, "org");
  return act(UUID.test(org) ? `${P}?merchant=${org}#agreement` : P, async () => asUser(async (q) => {
    const [a] = await q<{ terms: Record<string, number>; version: number }>("select terms, version from public.merchant_agreements where organization_id = $1 and status = 'active'", [org]);
    if (String(a?.version ?? 0) !== str(f, "version")) throw new Error("Someone saved newer terms while you were editing. Check them and try again.");
    const terms = mergeTerms(a?.terms ?? {}, Object.fromEntries(TERMS.map((t) => [t.key, str(f, t.key)])));
    await q("select public.set_merchant_agreement($1, $2, $3)", [org, JSON.stringify(terms), str(f, "notes") || null]);
    return `Agreement version ${(a?.version ?? 0) + 1} is in force.`;
  }));
}

/** A first email to a shop that agreed to hear from us. It joins the work queue; a person personalises and sends it. */
export async function draftFollowup(f: FormData) {
  return act(P, async () => {
    const user = await requirePlatformRole(["owner", "admin", "dispatcher"]), id = str(f, "id");
    const [p] = await asUser((q) => q<{ name: string; category: string | null; perDay: number | null; stage: string; consent: boolean }>(
      `select business_name name, category, est_daily_orders "perDay", pipeline_stage stage, consent_to_contact consent from public.merchant_prospects where id = $1`, [id]));
    if (!p?.consent) throw new Error("This business has not agreed to be contacted.");
    const [open] = await asUser((q) => q("select 1 from public.prospect_tasks where prospect_id = $1 and kind = 'review_followup_draft' and status = 'open'", [id]));
    if (open) throw new Error("A draft for this business already waits in the work queue.");
    const reason = p.stage === "AT_RISK" ? "at_risk" as const : "interest" as const, d = await merchantFollowup({ ...p, reason }, { user });
    await withService(user, (q) => q("select public.record_followup_draft($1, $2, $3, $4)", [id, reason, d.subject, d.body]));
    return `Draft added to the work queue${d.ai ? "" : ", from the standard text"}. Nothing was sent.`;
  });
}
