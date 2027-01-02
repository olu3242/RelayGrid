import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, when } from "../../_ui/ui";
import { UUID } from "@/domains/orders/search";
import { EVIDENCE, nextEvidence, TERMS } from "@/domains/commercial/evidence";
import { decideApplication, openMerchantAccount, recordEvidence, saveAgreement, addProspect, advance, closeTask, draftFollowup, qualify, recordLegacyEvidence } from "./actions";
import { PIPELINE_STAGES } from "@/domains/commercial/pipeline";

const STAGES = ["lead", "contacted", "qualified", "pilot_offered", "onboarding", "won", "lost"];

export const maxDuration = 90;

export default async function CRM({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const pick = (k: string) => { const v = sp[k]; return typeof v === "string" && UUID.test(v) ? v : null; };
  const pid = pick("prospect"), mid = pick("merchant");
  const d = await asUser(async (q) => ({
    open: pid ? (await q<{ id: string; business_name: string; contact_email: string | null; validation_stage: string; validation_evidence: Record<string, Record<string, unknown>>; org: string | null; act: { gates: Record<string, boolean>; eligible: boolean; first_delivery_completed: boolean } }>(
      `select id::text, business_name, contact_email, validation_stage, validation_evidence, converted_organization_id::text org, public.merchant_activation_eligibility(id) act from public.merchant_prospects where id = $1`, [pid]))[0] ?? null : null,
    applications: await q<{ id: string; prospect: string; business: string; contact: string | null; email: string; phone: string | null; address: string; zip: string; category: string | null; daily: number | null; at: Date }>(
      "select a.id::text, m.id::text prospect, m.business_name business, m.contact_name contact, m.contact_email email, m.contact_phone phone, a.pickup_address address, a.postal_code zip, m.category, m.est_daily_orders daily, a.created_at at from public.merchant_applications a join public.merchant_prospects m on m.id = a.prospect_id where a.status = 'waiting' order by a.created_at limit 20"),
    totals: (await q<{ s: Record<string, number> & { targets: Record<string, number> } }>("select public.commercial_validation_summary() s"))[0]!.s,
    agreements: await q<{ id: string; name: string; version: number | null; terms: Record<string, number> | null; notes: string | null; since: Date | null }>(
      "select o.id::text, o.name, a.version, a.terms, a.notes, a.effective_from since from public.organizations o left join public.merchant_agreements a on a.organization_id = o.id and a.status = 'active' where o.kind = 'merchant' order by o.name limit 200"),
    prospects: await q<{ id: string; business_name: string; contact_name: string | null; contact_email: string | null; postal_code: string | null; category: string | null; est_daily_orders: number | null; stage: string; pipeline_stage: string; qualified: string | null; source: string; consent_to_contact: boolean; last_touch_at: Date | null; created_at: Date }>(
      "select id::text, business_name, contact_name, contact_email, postal_code, category, est_daily_orders, stage, pipeline_stage, qualification->>'result' qualified, source, consent_to_contact, last_touch_at, created_at from public.merchant_prospects order by created_at desc limit 100"),
    stageCounts: await q<{ s: string; n: number }>("select pipeline_stage s, count(*)::int n from public.merchant_prospects group by 1"),
    tasks: await q<{ id: string; kind: string; title: string; owner_role: string; due_at: Date | null; detail: Record<string, unknown> }>(
      "select id::text, kind, title, owner_role, due_at, detail from public.prospect_tasks where status = 'open' order by due_at nulls last limit 50"),
    merchants: await q<{ id: string; name: string }>("select id::text, name from public.organizations where kind = 'merchant' order by name"),
    lifecycle: await q<{ prospect_id: string; business_name: string; pipeline_stage: string; organization_id: string | null; steps: { step: string; status: string; legacy?: boolean }[]; next_step: string | null; legacy_evidence: boolean }>(
      "select prospect_id::text, business_name, pipeline_stage, organization_id::text, steps, next_step, legacy_evidence from public.merchant_lifecycle_board() where organization_id is not null limit 50"),
    drafts: await q<{ subject: string | null; body: string; created_at: Date }>("select subject, body, created_at from public.notifications where category = 'marketing_draft' order by created_at desc limit 5"),
  }));
  const pipeline = STAGES.map((s) => ({ s, n: d.prospects.filter((p) => p.stage === s).length, daily: d.prospects.filter((p) => p.stage === s).reduce((a, p) => a + (p.est_daily_orders ?? 0), 0) }));
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Merchant CRM" subtitle="Founder-led pipeline. Outreach is personal; any automated follow-ups are drafts for review only — nothing is sent." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        {d.applications.length > 0 && <Card title="Applications" className="xl:col-span-3" label="recorded">
          <ul className="divide-y divide-cloud/10">{d.applications.map((x) => <li key={x.id} className="grid gap-3 py-4 first:pt-0 last:pb-0 lg:grid-cols-2 lg:items-end"><div className="min-w-0 text-sm"><p className="font-semibold">{x.business}</p>
            <p className="break-words text-soft">{[x.contact, x.email, x.phone].filter(Boolean).join(", ")}</p><p className="break-words text-soft">Pickup at {x.address}, {x.zip}. {x.category ?? "No category"}, about {x.daily ?? "?"} a day.</p><p className="text-xs text-quiet">Applied {when(x.at)}</p></div>
            <form action={decideApplication} className="flex flex-wrap items-end gap-2"><input type="hidden" name="id" value={x.id} /><label className="min-w-48! flex-1">What you checked, or why not<input name="reason" required minLength={5} maxLength={300} aria-label={`What you checked at ${x.business}`} /></label>
              <Button name="decision" value="yes">Approve</Button><Button name="decision" value="no" variant="danger">Decline</Button></form></li>)}</ul>
          <p className="mt-3 text-xs text-quiet">Call them first. Approving opens their account and gives you a one-time link to send; no message goes out by itself.</p></Card>}
        <Card title="Pipeline" className="xl:col-span-3" label="recorded">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-7">{pipeline.map((p) => (
            <div key={p.s} className="rounded-xl border border-cloud/10 p-3"><div className="text-xs text-quiet">{p.s.replace("_", " ")}</div><div className="font-display text-2xl">{p.n}</div><div className="text-2xs text-quiet">{p.daily} est. orders/day (stated, unverified)</div></div>
          ))}</div>
        </Card>
        <Card title="Merchant pipeline (derived from recorded evidence)" fold className="xl:col-span-3" label="recorded">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-6 xl:grid-cols-11">{PIPELINE_STAGES.map((s) => (
            <div key={s} className="rounded-xl border border-cloud/10 p-2"><div className="text-2xs text-quiet">{s.replaceAll("_", " ")}</div><div className="font-display text-xl">{d.stageCounts.find((c) => c.s === s)?.n ?? 0}</div></div>
          ))}</div>
          <p className="mt-2 text-2xs text-quiet">Stages move only when evidence is recorded (qualification answers, interview notes, accepted price, signed commitment, activation gates, deliveries). Nothing here contacts a merchant.</p>
        </Card>
        {d.open && <ProspectCard p={d.open} />}
        <Card title="Commercial proof" fold className="xl:col-span-3" label="recorded">
          <p className="text-sm text-soft">{d.totals.interviews} of {d.totals.targets.interviews} interviews · {d.totals.price_conversations} of {d.totals.targets.price_conversations} price conversations · {d.totals.pilot_commitments} of {d.totals.targets.pilot_commitments} signed commitments · {d.totals.active} active · {d.totals.declined} declined. Open a prospect below to record what happened.</p>
        </Card>
        {d.agreements.length > 0 && <div id="agreement" className="min-w-0 xl:col-span-3"><Card title="Merchant agreements" label="recorded">
          <Table label="Merchant agreements" head={["Merchant", "Version", ...TERMS.map((t) => t.label.replace(" ($)", "")), ""]} rows={d.agreements.map((m) => [m.name, m.version ?? "none", ...TERMS.map((t) => (m.terms?.[t.key] === undefined ? "—" : usd(m.terms[t.key]))),
            <a key="e" className="text-sm font-semibold text-accent underline-offset-4 hover:underline" href={`/app/crm?merchant=${m.id}#agreement`}>{m.version ? "Change" : "Set terms"}</a>])} />
          {d.agreements.filter((m) => m.id === mid).map((m) => <form key={m.id} action={saveAgreement} className="mt-4 grid gap-3 border-t border-cloud/10 pt-4 md:grid-cols-4">{hidden("org", m.id)}{hidden("version", String(m.version ?? 0))}
            <h3 className="font-semibold md:col-span-4">Agreed charges for {m.name}</h3>
            {TERMS.map((t) => <label key={t.key}>{t.label}<input name={t.key} type="number" min={0} max={1000} step="0.01" defaultValue={m.terms?.[t.key] === undefined ? "" : m.terms[t.key]! / 100} /></label>)}
            <label className="md:col-span-3">Where the signed agreement is kept<input name="notes" required minLength={3} maxLength={500} defaultValue={m.notes ?? ""} /></label><div className="flex items-end"><Button>Save agreement</Button></div></form>)}
          <p className="mt-3 text-xs text-quiet">An empty charge falls back to the standard return policy; when nobody was at the door, an empty charge is held for Finance to decide. Delivery prices come from Settings, not from here. Owner or admin with two-factor verification.</p>
        </Card></div>}
        <Card title="Merchant lifecycle" fold={!d.lifecycle.length} note={d.lifecycle.length} className="xl:col-span-3" label="recorded">
          <Table label="Merchant lifecycle" head={["Merchant", "Stage", "Interest → Retention", "Next step", "Legacy evidence"]} empty="No converted merchants yet."
            rows={d.lifecycle.map((m) => [m.business_name, m.pipeline_stage.replaceAll("_", " "),
              <span key="s" className="flex flex-wrap gap-1 text-2xs">{m.steps.map((x) => <span key={x.step} title={x.status} className={`rounded px-1.5 py-0.5 ${x.status === "done" ? "bg-signal/20 text-signal" : x.status === "at_risk" || x.status === "lost" ? "bg-bad/20 text-bad" : "bg-cloud/10 text-quiet"}`}>{x.step.replace("_", " ")}{x.legacy ? "*" : ""}</span>)}</span>,
              m.next_step?.replace("_", " ") ?? "complete", m.legacy_evidence ? "yes" : "no"])} />
          <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-accent">Record evidence for a legacy merchant</summary>
            <form action={recordLegacyEvidence} className="mt-3 grid gap-3 md:grid-cols-4">
              <label className="md:col-span-2">Merchant<select name="id" required>{d.lifecycle.map((m) => <option key={m.prospect_id} value={m.prospect_id}>{m.business_name}</option>)}</select></label>
              <label>Evidence<select name="stage"><option value="INTERVIEWED">Interviewed</option><option value="INTERESTED">Interested</option><option value="PRICE_ACCEPTED">Price accepted</option><option value="PILOT_COMMITTED">Pilot committed</option></select></label>
              <label>When it happened<input name="occurred_on" type="date" required /></label>
              <label className="md:col-span-2">Where the original is kept<input name="source_document" required minLength={3} placeholder="e.g. signed letter PL-0007, email of 10 Jun" /></label>
              <label className="md:col-span-2">Interview notes<input name="notes" /></label>
              <label className="md:col-span-2">Stated need<input name="stated_need" /></label>
              <label>Accepted price (¢)<input name="price_cents" type="number" min={1} /></label>
              <label>Accepted by<input name="accepted_by" /></label>
              <label>Signed reference<input name="signed_ref" /></label>
              <label>Committed by<input name="committed_by" /></label>
              <div className="flex items-end"><Button>Record evidence</Button></div>
            </form>
            <p className="mt-2 text-xs text-quiet">Only for merchants converted before evidence was required. Enter what actually happened, in order, with where the original is kept. Steps marked * were entered this way. Owner/admin with MFA; audited.</p>
          </details>
        </Card>
        <Card title="Pipeline work queue" fold={!d.tasks.length} note={`${d.tasks.length} open`} className="xl:col-span-3" label="recorded">
          <Table head={["Task", "Owner", "Due", "Detail", "Close"]} empty="No open pipeline work." rows={d.tasks.map((t) => [
            <span key="t" className="text-xs">{t.title}<div className="text-quiet">{t.kind.replaceAll("_", " ")}</div></span>, t.owner_role, t.due_at ? when(t.due_at) : "—",
            <span key="d" className="block max-w-md whitespace-pre-wrap text-2xs text-quiet">{t.kind === "review_followup_draft"
              ? `${String(t.detail.subject)}\n${String(t.detail.body)}\n${t.detail.sendable ? "consent recorded — you may send it yourself" : "NO contact consent — do not send"}`
              : JSON.stringify(t.detail)}</span>,
            <form key="c" action={closeTask} className="flex min-w-60 gap-1">{hidden("id", t.id)}
              <select name="status" defaultValue="done" aria-label={`Result for ${t.title}`}><option>done</option><option>cancelled</option></select>
              <input name="outcome" aria-label={`Outcome of ${t.title}`} placeholder="outcome" required minLength={3} /><Button variant="ghost">Close</Button>
            </form>,
          ])} />
        </Card>
        <Card title="Prospects" className="xl:col-span-2" label="recorded">
          <Table head={["Business", "Contact", "ZIP", "Est./day", "Stage", "Pipeline", "Source", "Last touch", "Move"]} empty="No prospects." rows={d.prospects.map((p) => [
            <span key="b"><a className="font-semibold text-accent underline-offset-4 hover:underline" href={`/app/crm?prospect=${p.id}#prospect`}>{p.business_name}</a><div className="text-2xs text-quiet">{p.category}</div></span>,
            <span key="c" className="text-xs">{p.contact_name}<div className="text-quiet">{p.contact_email}</div>{!p.consent_to_contact ? <div className="text-warn">no contact consent</div> : p.stage !== "lost" && <form action={draftFollowup} className="mt-1">{hidden("id", p.id)}<Button variant="ghost" aria-label={`Draft an email to ${p.business_name}`}>Draft an email</Button></form>}</span>,
            p.postal_code ?? "—", p.est_daily_orders ?? "—", <StatusBadge key="s" s={p.stage} />,
            <span key="pl" className="text-xs">{p.pipeline_stage.replaceAll("_", " ")}{["PROSPECT", "INTEREST_RECEIVED", "QUALIFIED", "INTERVIEWED"].includes(p.pipeline_stage) && (
              <details className="mt-1"><summary className="cursor-pointer text-quiet">{p.qualified ? `re-qualify (${p.qualified.replace("_", " ")})` : "qualify"}</summary>
                <form action={qualify} className="mt-1 grid gap-1">{hidden("id", p.id)}
                  {["decision_maker", "delivery_need", "window_fit"].map((k) => <label key={k} className="flex-row! items-center gap-1 text-2xs"><input type="checkbox" name={k} className="w-auto!" />{k.replace("_", " ")}</label>)}
                  <input name="current_method" aria-label={`Current delivery method of ${p.business_name}`} placeholder="current delivery method" /><Button variant="ghost">Record</Button>
                </form></details>)}</span>,
            p.source, when(p.last_touch_at ?? p.created_at),
            ["won", "lost"].includes(p.stage) ? null : (
              <form key="m" action={advance} className="flex min-w-72 gap-1">{hidden("id", p.id)}
                <select name="stage" aria-label={`Move ${p.business_name} to`} defaultValue={STAGES[STAGES.indexOf(p.stage) + 1]}>{STAGES.filter((s) => s !== p.stage).map((s) => <option key={s}>{s}</option>)}</select>
                <select name="org" aria-label={`Merchant account for ${p.business_name}`} defaultValue=""><option value="">(org if won)</option>{d.merchants.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
                <input name="note" aria-label={`Note for ${p.business_name}`} placeholder="note / lost reason" /><Button variant="ghost">Move</Button>
              </form>),
          ])} />
        </Card>
        <div className="min-w-0 space-y-4">
          <Card title="Add prospect" fold={!!d.prospects.length}>
            <form action={addProspect} className="grid gap-2">
              <label>Business<input name="business_name" required minLength={2} /></label>
              <label>Contact<input name="contact_name" /></label>
              <label>Email<input name="contact_email" type="email" /></label>
              <div className="grid grid-cols-2 gap-2"><label>ZIP<input name="postal_code" pattern="\d{5}" /></label><label>Est./day<input name="est_daily_orders" type="number" min={0} /></label></div>
              <label>Category<select name="category">{["florist", "bakery", "restaurant", "pharmacy", "retail", "medical", "legal", "other"].map((c) => <option key={c}>{c}</option>)}</select></label>
              <label className="flex-row! items-center gap-2"><input type="checkbox" name="consent" className="w-auto!" /> Contact consent recorded</label>
              <Button>Add</Button>
            </form>
          </Card>
          <Card title="Draft follow-ups (never sent)" fold note={d.drafts.length} label="recorded">
            <Table head={["Draft", "Created"]} empty="No drafts." rows={d.drafts.map((x, i) => [<span key={i} className="text-xs">{x.subject ?? x.body.slice(0, 80)}</span>, when(x.created_at)])} />
          </Card>
        </div>
      </div>
    </>
  );
}

type Open = { id: string; business_name: string; contact_email: string | null; validation_stage: string; validation_evidence: Record<string, Record<string, unknown>>; org: string | null; act: { gates: Record<string, boolean>; eligible: boolean; first_delivery_completed: boolean } };

/** B99: one prospect from first interview to active merchant. */
function ProspectCard({ p }: { p: Open }) {
  const next = nextEvidence(p.validation_stage), step = next ? EVIDENCE[next]! : null, id = <input type="hidden" name="id" value={p.id} />;
  return (
    <div id="prospect" className="min-w-0 xl:col-span-3"><Card title={p.business_name} label="recorded" actions={<a className="text-sm font-semibold text-accent underline-offset-4 hover:underline" href="/app/crm">Close</a>}>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-4">
          <h3 className="text-sm font-semibold">What is on record</h3>
          <ul className="space-y-3 text-sm">{Object.entries(p.validation_evidence).filter(([k]) => EVIDENCE[k] || k === "DECLINED").map(([k, v]) => <li key={k}>{EVIDENCE[k]?.title ?? "Declined"}<div className="break-words text-xs text-quiet">
            {Object.entries(v).filter(([x]) => !["recorded_at", "recorded_by"].includes(x)).map(([x, y]) => `${x === "price_cents" ? "price" : x.replaceAll("_", " ")}: ${x === "price_cents" ? usd(Number(y)) : String(y)}`).join(" · ")}</div></li>)}</ul>
          {!Object.keys(p.validation_evidence).length && <p className="text-sm text-quiet">Nothing yet.</p>}
          {step ? <form action={recordEvidence} className="grid gap-3 border-t border-cloud/10 pt-4">{id}<input type="hidden" name="stage" value={next!} /><h4 className="text-sm font-semibold">Next: {step.title.toLowerCase()}</h4>
            {step.fields.map((x) => <label key={x.name}>{x.label}<input name={x.name} type={x.type ?? "text"} required minLength={x.min} {...(x.type === "number" ? { min: 0.01, step: "0.01" } : {})} /></label>)}
            {next === "ACTIVE" && !p.org && <p className="text-sm text-soft">Create the merchant account first.</p>}
            <div><Button disabled={next === "ACTIVE" && !p.org}>Record {step.title.toLowerCase()}</Button></div></form> : <p className="text-sm text-soft">{p.validation_stage === "DECLINED" ? "They declined. Add a new prospect if they come back." : "Every step is recorded."}</p>}
          {!["DECLINED", "ACTIVE"].includes(p.validation_stage) && <details><summary className="cursor-pointer text-sm text-soft">They said no</summary><form action={recordEvidence} className="mt-2 flex flex-wrap items-end gap-2">{id}<input type="hidden" name="stage" value="DECLINED" /><label className="min-w-48! flex-1">Their reason<input name="reason" required minLength={3} /></label><Button variant="danger">Record as declined</Button></form></details>}
        </div>
        <div className="min-w-0 space-y-4">
          <h3 className="text-sm font-semibold">Ready to deliver for them?</h3>
          <ul className="space-y-2 text-sm">{Object.entries(p.act.gates).map(([k, ok]) => <li key={k} className="flex items-center justify-between gap-3"><span className="first-letter:uppercase">{k.replaceAll("_", " ")}</span><StatusBadge s={ok ? "completed" : "open"} /></li>)}</ul>
          <p className="text-sm">{p.act.eligible ? (p.act.first_delivery_completed ? "Ready, and the first delivery is done." : "Ready. The first delivery is still to come.") : "Not ready until every line above is complete."}</p>
          {p.org ? <p className="text-sm"><a className="font-semibold text-accent underline-offset-4 hover:underline" href={`/app/crm?merchant=${p.org}#agreement`}>Agreed charges</a> · verify the business in the Command center</p>
            : p.validation_stage !== "DECLINED" && <form action={openMerchantAccount} className="grid gap-3 border-t border-cloud/10 pt-4">{id}<h4 className="text-sm font-semibold">Create their merchant account</h4>
              <label>Business name<input name="name" required minLength={2} maxLength={120} defaultValue={p.business_name} /></label><label>Owner&apos;s email<input name="email" type="email" required defaultValue={p.contact_email ?? ""} /></label><div><Button variant="ghost">Create merchant account</Button></div></form>}
        </div>
      </div>
    </Card></div>
  );
}
