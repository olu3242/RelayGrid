import { headers } from "next/headers";
import { asUser } from "@/server/auth";
import { IN_SCOPE, orderScope, scopeParams } from "@/server/order-scope";
import { UUID } from "@/domains/orders/search";
import { labelText, labelUrl, MAX_LABEL_ORDERS } from "@/domains/labels/label";
import { qrCode } from "@/lib/qr";
import { PageHeader, short } from "../../_ui/ui";
import { StopPicture } from "../../_ui/stop-picture";
import { PrintButton } from "./print-button";

type Row = { id: string; code: string; n: number; ref: string | null; org: string | null; pickup_address: string; pickup_postal_code: string; dropoff_address: string; dropoff_postal_code: string; recipient_name: string | null };
const PAPER = { sheet: { name: "Letter paper, 4 per page", css: "@page{size:letter;margin:.5in .25in}.label{height:5in}" }, roll: { name: "Label printer, 4 × 6 in", css: "@page{size:4in 6in;margin:0}.labels{display:block!important}.label{height:6in;break-inside:avoid}.label+.label{break-before:page}" } };
const place = (a: string, z: string) => (a.includes(z) ? a : `${a}, ${z}`);

/** One label per parcel: what to do at each end as a picture and a word, and the code that is scanned there. No phone number, no price. */
export async function LabelSheet({ sp, base }: { sp: Record<string, string | string[] | undefined>; base: string }) {
  const ids = String(sp.ids ?? "").split(",").filter((x) => UUID.test(x)).slice(0, MAX_LABEL_ORDERS), paper = sp.paper === "roll" ? "roll" : "sheet";
  const rows = ids.length ? await asUser(async (q, s) => q<Row>(`select o.id::text, l.code, o.package_count n, o.merchant_reference ref, g.name org, o.pickup_address, o.pickup_postal_code, o.dropoff_address, o.dropoff_postal_code, o.recipient_name
      from public.order_labels l join public.delivery_orders o on o.id = l.order_id left join public.organizations g on g.id = o.organization_id
     where ${IN_SCOPE} and o.id = any($4::uuid[]) order by array_position($4::uuid[], o.id)`, [...scopeParams(await orderScope(q, s.sub)), ids])) : [];
  const h = await headers(), site = process.env.AUTH_SITE_URL?.replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const labels = rows.flatMap((o) => Array.from({ length: o.n }, (_, i) => ({ o, i: i + 1, qr: qrCode(labelUrl(site, o.code, i + 1)) })));
  const a = "text-sm font-semibold text-accent underline-offset-4 hover:underline";
  if (!labels.length) return <><PageHeader title="No labels here" subtitle="Open an order and choose “Print label”." /><a className={a} href={base}>Back</a></>;
  return (
    <>
      <style>{`@media print{${PAPER[paper].css}}`}</style>
      <div className="no-print">
        <PageHeader title={labels.length === 1 ? "Parcel label" : `${labels.length} parcel labels`} subtitle="Stick one on each parcel. The courier scans it when taking the parcel and again when handing it over."><PrintButton /></PageHeader>
        <nav aria-label="Paper" className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          {(Object.keys(PAPER) as (keyof typeof PAPER)[]).map((k) => k === paper ? <b key={k} aria-current="true">{PAPER[k].name}</b> : <a key={k} className={a} href={`${base}/labels?ids=${rows.map((r) => r.id).join(",")}&paper=${k}`}>{PAPER[k].name}</a>)}
          <a className={a} href={rows.length === 1 ? `${base}/${base.endsWith("customer") ? "orders/" : ""}${rows[0]!.id}` : base}>Back</a>
        </nav>
      </div>
      <div className="labels">{labels.map(({ o, i, qr }) => (
        <article key={`${o.id}-${i}`} className="label" data-label={labelText(o.code, i)} aria-label={`Label ${i} of ${o.n} for ${o.ref ?? short(o.id)}`}>
          <header><b>{o.ref ?? short(o.id)}</b><span>Parcel {i} of {o.n}</span></header>
          <section><StopPicture kind="pickup" className="size-14" /><div><h2>1. Pickup</h2>{o.org && <p><b>{o.org}</b></p>}<p>{place(o.pickup_address, o.pickup_postal_code)}</p></div></section>
          <div className="label-code"><svg viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} role="img" aria-label="Code to scan" shapeRendering="crispEdges"><path d={`M-4-4h${qr.size + 8}v${qr.size + 8}h-${qr.size + 8}z`} fill="#fff" /><path d={qr.path} fill="#000" /></svg>
            <p>Scan at pickup.<br />Scan again at drop-off.<small>{labelText(o.code, i)}</small></p></div>
          <section><StopPicture kind="dropoff" className="size-14" /><div><h2>2. Drop-off</h2>{o.recipient_name && <p><b>{o.recipient_name}</b></p>}<p>{place(o.dropoff_address, o.dropoff_postal_code)}</p></div></section>
          <footer>Ziplogistics</footer>
        </article>))}</div>
    </>
  );
}
