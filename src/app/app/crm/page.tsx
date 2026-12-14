import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { addProspect, advance } from "./actions";

const STAGES = ["lead", "contacted", "qualified", "pilot_offered", "onboarding", "won", "lost"];

export default async function CRM({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    prospects: await q<{ id: string; business_name: string; contact_name: string | null; contact_email: string | null; postal_code: string | null; category: string | null; est_daily_orders: number | null; stage: string; source: string; consent_to_contact: boolean; last_touch_at: Date | null; created_at: Date }>(
      "select id::text, business_name, contact_name, contact_email, postal_code, category, est_daily_orders, stage, source, consent_to_contact, last_touch_at, created_at from public.merchant_prospects order by created_at desc limit 100"),
    merchants: await q<{ id: string; name: string }>("select id::text, name from public.organizations where kind = 'merchant' order by name"),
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
        <Card title="Prospects" className="xl:col-span-2" label="recorded">
          <Table head={["Business", "Contact", "ZIP", "Est./day", "Stage", "Source", "Last touch", "Move"]} empty="No prospects." rows={d.prospects.map((p) => [
            <span key="b"><div>{p.business_name}</div><div className="text-[11px] text-cloud/45">{p.category}</div></span>,
            <span key="c" className="text-xs">{p.contact_name}<div className="text-cloud/50">{p.contact_email}</div>{!p.consent_to_contact && <div className="text-amber-200/70">no contact consent</div>}</span>,
            p.postal_code ?? "—", p.est_daily_orders ?? "—", <StatusBadge key="s" s={p.stage} />, p.source, when(p.last_touch_at ?? p.created_at),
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
