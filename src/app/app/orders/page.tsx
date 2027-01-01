import Link from "next/link";
import { asUser } from "@/server/auth";
import { IN_SCOPE, orderScope, scopeParams } from "@/server/order-scope";
import { likeContains, ORDER_GROUPS, ORDER_PAGE, orderQuery, parseOrderFilter, type OrderGroup } from "@/domains/orders/search";
import { Button, Card, Flash, PageHeader, short, StatusBadge, Table, usd, when } from "../../_ui/ui";

type Row = { id: string; ref: string | null; status: string; org: string | null; price: number | null; recipient_name: string | null; dropoff_address: string; created_at: Date };
const link = "font-semibold text-signal underline-offset-4 hover:underline";

/** B97: every order, not just the latest 50. Keyset paging, so a deep page costs the same as the first. */
export default async function Orders({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, f = parseOrderFilter(sp);
  const rows = await asUser(async (q, s) => q<Row>(`select o.id::text, o.merchant_reference ref, o.status, g.name org, o.quoted_price_cents price, o.recipient_name, o.dropoff_address, o.created_at
      from public.delivery_orders o left join public.organizations g on g.id = o.organization_id
     where ${IN_SCOPE}
       and ($4::text is null or o.merchant_reference ilike $4 or o.recipient_name ilike $4 or o.dropoff_address ilike $4 or o.pickup_address ilike $4 or o.id::text like $5)
       and ($6::text[] is null or o.status = any($6))
       and ($7::date is null or o.created_at >= $7::date::timestamp at time zone 'America/Chicago')
       and ($8::date is null or o.created_at < ($8::date + 1)::timestamp at time zone 'America/Chicago')
       and ($9::uuid is null or (o.created_at, o.id) < (select b.created_at, b.id from public.delivery_orders b where b.id = $9))
     order by o.created_at desc, o.id desc limit ${ORDER_PAGE + 1}`,
    [...scopeParams(await orderScope(q, s.sub)), f.q ? likeContains(f.q) : null, `${f.q.toLowerCase().replace(/[^0-9a-f-]/g, "!")}%`, f.group ? [...ORDER_GROUPS[f.group].statuses] : null, f.from, f.to, f.before]));
  const more = rows.length > ORDER_PAGE, page = rows.slice(0, ORDER_PAGE), filtered = !!orderQuery(f);
  return (
    <>
      <PageHeader title="Orders" subtitle="Find any delivery, past or present, and open it for its history and proof." />
      <Flash sp={sp} />
      <Card title="Search" label="recorded">
        <form method="get" role="search" className="grid gap-3 md:grid-cols-5">
          <label className="md:col-span-2">Reference, recipient or address<input name="q" type="search" maxLength={100} defaultValue={f.q} /></label>
          <label>Status<select name="status" defaultValue={f.group ?? ""}><option value="">All</option>{(Object.keys(ORDER_GROUPS) as OrderGroup[]).map((g) => <option key={g} value={g}>{ORDER_GROUPS[g].label}</option>)}</select></label>
          <label>Created from<input name="from" type="date" defaultValue={f.from ?? ""} /></label>
          <label>Created to<input name="to" type="date" defaultValue={f.to ?? ""} /></label>
          <div className="flex items-center gap-3 md:col-span-5"><Button>Search</Button>{filtered && <Link className={`${link} text-sm`} href="/app/orders">Clear</Link>}</div>
        </form>
        <div className="mt-5"><Table label="Orders" head={["Order", "Status", "Business", "Price", "Recipient", "Drop-off", "Created"]} empty={filtered || f.before ? "No orders match." : "No orders yet."} rows={page.map((o) => [
          <a key="o" className={`${link} font-mono text-xs`} href={`/app/orders/${o.id}`}>{o.ref ?? short(o.id)}</a>, <StatusBadge key="s" s={o.status} />, o.org ?? "—", usd(o.price), o.recipient_name ?? "—",
          <span key="d" className="text-cloud/70">{o.dropoff_address}</span>, when(o.created_at)])} /></div>
        {(more || f.before) && <nav aria-label="Pages" className="mt-4 flex gap-4 text-sm">
          {f.before && <a className={link} href={`/app/orders?${orderQuery(f)}`}>Newest</a>}
          {more && <a className={link} href={`/app/orders?${orderQuery(f, page.at(-1)!.id)}`}>Older orders</a>}
        </nav>}
      </Card>
    </>
  );
}
