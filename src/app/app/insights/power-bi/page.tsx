import { headers } from "next/headers";
import Link from "next/link";
import { asUser } from "@/server/auth";
import { MEASURES, powerQuery, RELATIONS, TABLES, type TableName } from "@/domains/reporting/model";
import { Button, Card, Flash, PageHeader, Table, when } from "../../../_ui/ui";
import { ShowOnce } from "../../../_ui/once";
import { CopyButton } from "../../../_ui/share";
import { endReportKey, makeReportKey } from "./actions";

const Code = ({ name, text }: { name: string; text: string }) => <details className="rounded-xl border border-cloud/10 p-3"><summary className="cursor-pointer text-sm font-semibold">{name}</summary><div className="mt-3"><CopyButton text={text} /></div>
  <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-black/30 p-3 text-xs text-soft focus-visible:outline-2 focus-visible:outline-signal" tabIndex={0} aria-label={name}>{text}</pre></details>;

/** How the owner connects Power BI: a key, one query for each table, and the measures that give the same numbers as the Insights page. */
export default async function PowerBi({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, h = await headers(), host = h.get("x-forwarded-host") ?? h.get("host"), site = process.env.AUTH_SITE_URL?.replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${host}`;
  const d = await asUser(async (q) => ({
    ...(await q<{ owner: boolean; on: boolean }>("select app_private.is_platform_role(array['owner','admin']) owner, (public.features_on()->>'report_feed')::boolean \"on\""))[0]!,
    keys: await q<{ id: string; name: string; hint: string; created_at: Date; last_used_at: Date | null }>("select id::text, name, hint, created_at, last_used_at from public.list_report_keys()"),
  }));
  return (
    <>
      <PageHeader title="Power BI" subtitle="Build your own reports from the same figures as the Insights page."><Link href="/app/insights" className="rounded-lg border border-cloud/20 px-3 py-1.5 text-sm font-semibold hover:bg-cloud/10">Back to Insights</Link></PageHeader>
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="1. Make a key" label="recorded">
          {!d.owner ? <p className="text-sm text-soft">Only an owner or admin of Ziplogistics can make a key.</p> : <>
            {!d.on && <p className="mb-3 text-sm text-amber-200/90">This is switched off. Turn on “Reports for Power BI” in <Link href="/app/settings" className="text-signal underline underline-offset-4">Settings</Link> first.</p>}
            <Table label="Report keys" head={["Name", "Ends in", "Made", "Last used", ""]} empty="No keys yet." rows={d.keys.map((k) => [k.name, <code key="h">…{k.hint}</code>, when(k.created_at), k.last_used_at ? when(k.last_used_at) : "never",
              <form key="e" action={endReportKey}><input type="hidden" name="id" value={k.id} /><Button variant="danger" aria-label={`Turn off ${k.name}`}>Turn off</Button></form>])} />
            {d.on && <div className="mt-4"><ShowOnce action={makeReportKey} button="Make a key" label="Your new key" note="Copy it now: it is shown only here and only once. Give it to Power BI as the password, and to nobody else."><label>What is it for<input name="name" required minLength={2} maxLength={60} placeholder="Power BI" /></label></ShowOnce></div>}</>}
          <p className="mt-3 text-xs text-quiet">A key can only read. It stops when you turn it off, when its maker loses access, or when the switch is off.</p>
        </Card>
        <Card title="What Power BI gets"><Table label="Report tables" head={["Table", "Holds"]} rows={(Object.keys(TABLES) as TableName[]).map((t) => [<code key="t">{t}</code>, TABLES[t].says])} />
          <p className="mt-3 text-sm text-soft">It never gets the name, phone number, address, note or photo of a recipient. Couriers are codes. Merchants appear by business name, so share reports with care.</p></Card>
        <Card title="2. Add the five tables" className="xl:col-span-2">
          <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-soft"><li>In Power BI Desktop choose Get data, then Blank query, then Advanced editor.</li><li>Paste one query below, choose Done, and give the query the name of its table. Do this for all five.</li>
            <li>When it asks how to sign in, choose Basic. The user name can be anything, such as “report”. The password is your key.</li></ol>
          <div className="grid gap-3 md:grid-cols-2">{(Object.keys(TABLES) as TableName[]).map((t) => <Code key={t} name={`Query: ${t}`} text={powerQuery(t, site)} />)}</div>
        </Card>
        <Card title="3. Connect the tables"><p className="mb-3 text-sm text-soft">In the model view, join these columns, many to one. Mark <code>dates</code> as the date table.</p>
          <Table label="Relationships" head={["From", "To", ""]} rows={RELATIONS.map(([a, b, note]) => [<code key="a" className="text-xs">{a}</code>, <code key="b" className="text-xs">{b}</code>, note ?? ""])} /></Card>
        <Card title="4. Add the measures"><p className="mb-3 text-sm text-soft">Add each line as a new measure. They follow the same rules as Insights and the weekly report.</p><Code name="Measures" text={MEASURES} />
          <p className="mt-3 text-sm text-soft">Money arrives in cents; the measures turn it into dollars. Times are San Antonio times.</p></Card>
      </div>
    </>
  );
}
