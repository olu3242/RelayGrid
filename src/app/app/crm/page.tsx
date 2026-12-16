import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { addProspect, advance, closeTask, qualify, recordLegacyEvidence } from "./actions";
import { PIPELINE_STAGES } from "@/domains/commercial/pipeline";

const STAGES = ["lead", "contacted", "qualified", "pilot_offered", "onboarding", "won", "lost"];

export default async function CRM({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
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
        <Card title="Pipeline" className="xl:col-span-3" label="recorded">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-7">{pipeline.map((p) => (
            <div key={p.s} className="rounded-xl border border-cloud/10 p-3"><div className="text-xs uppercase text-cloud/50">{p.s.replace("_", " ")}</div><div className="font-display text-2xl">{p.n}</div><div className="text-[11px] text-cloud/45">{p.daily} est. orders/day (stated, unverified)</div></div>
          ))}</div>
        </Card>
        <Card title="Merchant pipeline (derived from recorded evidence)" className="xl:col-span-3" label="recorded">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-6 xl:grid-cols-11">{PIPELINE_STAGES.map((s) => (
            <div key={s} className="rounded-xl border border-cloud/10 p-2"><div className="text-[10px] uppercase text-cloud/50">{s.replaceAll("_", " ")}</div><div className="font-display text-xl">{d.stageCounts.find((c) => c.s === s)?.n ?? 0}</div></div>
          ))}</div>
          <p className="mt-2 text-[11px] text-cloud/45">Stages move only when evidence is recorded (qualification answers, interview notes, accepted price, signed commitment, activation gates, deliveries). Nothing here contacts a merchant.</p>
        </Card>
        <Card title="Merchant lifecycle" className="xl:col-span-3" label="recorded">
          <Table label="Merchant lifecycle" head={["Merchant", "Stage", "Interest → Retention", "Next step", "Legacy evidence"]} empty="No converted merchants yet."
            rows={d.lifecycle.map((m) => [m.business_name, m.pipeline_stage.replaceAll("_", " "),
              <span key="s" className="flex flex-wrap gap-1 text-[10px]">{m.steps.map((x) => <span key={x.step} title={x.status} className={`rounded px-1.5 py-0.5 ${x.status === "done" ? "bg-signal/20 text-signal" : x.status === "at_risk" || x.status === "lost" ? "bg-red-500/20 text-red-300" : "bg-cloud/10 text-cloud/60"}`}>{x.step.replace("_", " ")}{x.legacy ? "*" : ""}</span>)}</span>,
              m.next_step?.replace("_", " ") ?? "complete", m.legacy_evidence ? "yes" : "no"])} />
          <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-signal">Record evidence for a legacy merchant</summary>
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
            <p className="mt-2 text-xs text-cloud/45">Only for merchants converted before evidence was required. Enter what actually happened, in order, with where the original is kept. Steps marked * were entered this way. Owner/admin with MFA; audited.</p>
          </details>
        </Card>
        <Card title="Pipeline work queue" className="xl:col-span-3" label="recorded">
          <Table head={["Task", "Owner", "Due", "Detail", "Close"]} empty="No open pipeline work." rows={d.tasks.map((t) => [
            <span key="t" className="text-xs">{t.title}<div className="text-cloud/45">{t.kind.replaceAll("_", " ")}</div></span>, t.owner_role, t.due_at ? when(t.due_at) : "—",
            <span key="d" className="block max-w-md whitespace-pre-wrap text-[11px] text-cloud/60">{t.kind === "review_followup_draft"
              ? `${String(t.detail.subject)}\n${String(t.detail.body)}\n${t.detail.sendable ? "consent recorded — you may send it yourself" : "NO contact consent — do not send"}`
              : JSON.stringify(t.detail)}</span>,
            <form key="c" action={closeTask} className="flex min-w-60 gap-1">{hidden("id", t.id)}
              <select name="status" defaultValue="done"><option>done</option><option>cancelled</option></select>
              <input name="outcome" placeholder="outcome" required minLength={3} /><Button variant="ghost">Close</Button>
            </form>,
          ])} />
        </Card>
        <Card title="Prospects" className="xl:col-span-2" label="recorded">
          <Table head={["Business", "Contact", "ZIP", "Est./day", "Stage", "Pipeline", "Source", "Last touch", "Move"]} empty="No prospects." rows={d.prospects.map((p) => [
            <span key="b"><div>{p.business_name}</div><div className="text-[11px] text-cloud/45">{p.category}</div></span>,
            <span key="c" className="text-xs">{p.contact_name}<div className="text-cloud/50">{p.contact_email}</div>{!p.consent_to_contact && <div className="text-amber-200/70">no contact consent</div>}</span>,
            p.postal_code ?? "—", p.est_daily_orders ?? "—", <StatusBadge key="s" s={p.stage} />,
            <span key="pl" className="text-xs">{p.pipeline_stage.replaceAll("_", " ")}{["PROSPECT", "INTEREST_RECEIVED", "QUALIFIED", "INTERVIEWED"].includes(p.pipeline_stage) && (
              <details className="mt-1"><summary className="cursor-pointer text-cloud/50">{p.qualified ? `re-qualify (${p.qualified.replace("_", " ")})` : "qualify"}</summary>
                <form action={qualify} className="mt-1 grid gap-1">{hidden("id", p.id)}
                  {["decision_maker", "delivery_need", "window_fit"].map((k) => <label key={k} className="flex-row! items-center gap-1 text-[11px]"><input type="checkbox" name={k} className="w-auto!" />{k.replace("_", " ")}</label>)}
                  <input name="current_method" placeholder="current delivery method" /><Button variant="ghost">Record</Button>
                </form></details>)}</span>,
            p.source, when(p.last_touch_at ?? p.created_at),
            ["won", "lost"].includes(p.stage) ? null : (
              <form key="m" action={advance} className="flex min-w-72 gap-1">{hidden("id", p.id)}
                <select name="stage" defaultValue={STAGES[STAGES.indexOf(p.stage) + 1]}>{STAGES.filter((s) => s !== p.stage).map((s) => <option key={s}>{s}</option>)}</select>
                <select name="org" defaultValue=""><option value="">(org if won)</option>{d.merchants.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
                <input name="note" placeholder="note / lost reason" /><Button variant="ghost">Move</Button>
              </form>),
          ])} />
        </Card>
        <div className="space-y-4">
          <Card title="Add prospect">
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
          <Card title="Draft follow-ups (never sent)" label="recorded">
            <Table head={["Draft", "Created"]} empty="No drafts." rows={d.drafts.map((x, i) => [<span key={i} className="text-xs">{x.subject ?? x.body.slice(0, 80)}</span>, when(x.created_at)])} />
          </Card>
        </div>
      </div>
    </>
  );
}
