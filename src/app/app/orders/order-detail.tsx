import { asUser } from "@/server/auth";
import { IN_SCOPE, orderScope, scopeParams } from "@/server/order-scope";
import { UUID } from "@/domains/orders/search";
import { Badge, Button, Card, Flash, PageHeader, short, StatusBadge, Table, usd, when } from "../../_ui/ui";
import { DeliveryMap } from "../../_ui/map";
import { StopPicture, StopTag } from "../../_ui/stop-picture";
import { LABEL_STATUSES } from "@/domains/labels/label";
import { legalHold, reviewConflicts } from "./actions";
import { makeLabels } from "./label-actions";

type Order = { plat: string | null; plng: string | null; lat: string | null; lng: string | null; id: string; organization_id: string; ref: string | null; status: string; org: string | null; price: number | null; service_level: string; package_count: number; weight_grams: number | null;
  pickup_address: string; pickup_postal_code: string; dropoff_address: string; dropoff_postal_code: string; recipient_name: string | null; recipient_phone: string | null; recipient_note: string | null;
  pickup_instructions: string | null; dropoff_instructions: string | null; window_start: Date | null; window_end: Date | null; created_at: Date; hold_reason: string | null; cancel_reason: string | null; mine: boolean };
type Photo = { id: string; kind: string | null; captured_at: Date | null; created_at: Date; content_type: string; status: string; legal_hold: boolean; legal_hold_reason: string | null; retention_until: string | null };

const words = (s: string) => s.replaceAll("_", " ");
/** Which end of the trip a photo belongs to. */
const END: Record<string, "pickup" | "dropoff"> = { pickup_photo: "pickup", delivery_photo: "dropoff", failed_attempt_photo: "dropoff" };
const SCANS: Record<string, string> = { pickup_scan: "Scanned at pickup", dropoff_scan: "Scanned at drop-off", label_problem: "Label could not be read" };
const PROOF: Record<string, string> = { pickup_photo: "Pickup photo", delivery_photo: "Delivery photo", failed_attempt_photo: "Failed attempt photo", signature: "Signature" };

/** B96: one order with its history and proof. Shared by businesses, operations and people who sent a package themselves. */
export async function OrderDetail({ id, sp, back }: { id: string; sp: Record<string, string | string[] | undefined>; back: { href: string; label: string } }) {
  const d = UUID.test(id) ? await asUser(async (q, s) => {
    const scope = await orderScope(q, s.sub);
    const [o] = await q<Order>(`select o.id::text, o.organization_id::text, o.merchant_reference ref, o.status, g.name org, o.quoted_price_cents price, o.service_level, o.package_count, o.weight_grams,
        o.pickup_address, o.pickup_postal_code, o.dropoff_address, o.dropoff_postal_code, o.recipient_name, o.recipient_phone, o.recipient_note, o.pickup_instructions, o.dropoff_instructions,
        o.pickup_lat plat, o.pickup_lng plng, o.dropoff_lat lat, o.dropoff_lng lng, o.window_start, o.window_end, o.created_at, o.hold_reason, o.cancel_reason, coalesce(o.customer_user_id = $1::uuid, false) mine
       from public.delivery_orders o left join public.organizations g on g.id = o.organization_id where ${IN_SCOPE} and o.id = $4`, [...scopeParams(scope), id]);
    if (!o) return null;
    return { o, scope,
      events: await q<{ id: string; to_status: string | null; from_status: string | null; event: string; reason: string | null; created_at: Date }>(
        "select id::text, to_status, from_status, event, reason, created_at from public.order_events where order_id = $1 order by created_at, id limit 200", [id]),
      label: (await q("select 1 from public.order_labels where order_id = $1", [id])).length > 0,
      custody: await q<{ id: string; kind: string; n: string | null; why: string | null; captured_at: Date }>(
        "select id::text, kind, case when payload ? 'label' then payload->>'package' end n, case kind when 'label_problem' then payload->>'note' end why, captured_at from public.custody_events where order_id = $1 and kind in ('pickup_scan','dropoff_scan','label_problem','pin_verified','recipient_confirmed','package_condition','return_handoff') order by captured_at limit 100", [id]),
      photos: await q<Photo>(`select e.id::text, c.kind, c.captured_at, e.created_at, e.content_type, e.status, e.legal_hold, e.legal_hold_reason, e.retention_until::text
         from public.evidence_objects e left join lateral (select kind, captured_at from public.custody_events c where c.order_id = e.order_id and c.storage_path = e.storage_path order by captured_at limit 1) c on true
        where e.order_id = $1 order by coalesce(c.captured_at, e.created_at)`, [id]),
      feedback: await q<{ rating: number; comment: string | null; created_at: Date }>("select rating, comment, created_at from public.delivery_feedback where order_id = $1 order by created_at", [id]),
      problems: await q<{ id: string; kind: string; status: string; created_at: Date; resolution: string | null }>("select id::text, kind, status, created_at, resolution from public.exceptions where order_id = $1 order by created_at", [id]),
      conflicts: scope.operates ? await q<{ to_status: string; from_status: string; captured_at: Date; outcome: string; reviewed_at: Date | null }>(
        "select to_status, from_status, captured_at, outcome, reviewed_at from public.courier_sync_conflicts where order_id = $1 order by captured_at limit 50", [id]) : [] };
  }) : null;
  const a = "text-sm font-semibold text-accent underline-offset-4 hover:underline";
  if (!d) return <><PageHeader title="Order not found" subtitle="It does not exist, or it is not one of yours." /><a className={a} href={back.href}>{back.label}</a></>;
  const { o, scope } = d, seesPhotos = scope.operates || o.mine || scope.photoShops.includes(o.organization_id);
  const history = [...d.events.map((e) => ({ k: `e${e.id}`, at: e.created_at, what: words(e.to_status && e.to_status !== e.from_status ? e.to_status : e.event), why: e.reason })),
    ...d.custody.map((c) => ({ k: `c${c.id}`, at: c.captured_at, what: (SCANS[c.kind] ?? words(c.kind)) + (c.n && o.package_count > 1 ? `, parcel ${c.n} of ${o.package_count}` : ""), why: c.why }))].sort((x, y) => +new Date(x.at) - +new Date(y.at));
  const facts: [React.ReactNode, React.ReactNode][] = [[<StopTag key="from" kind="pickup" />, `${o.pickup_address}, ${o.pickup_postal_code}`], [<StopTag key="to" kind="dropoff" />, `${o.dropoff_address}, ${o.dropoff_postal_code}`],
    ["Recipient", [o.recipient_name, o.recipient_phone].filter(Boolean).join(" · ") || "—"], ["Packages", `${o.package_count}${o.weight_grams ? ` · ${(o.weight_grams / 453.592).toFixed(1)} lb` : ""}`],
    ["Service", o.service_level], ["Window", o.window_start || o.window_end ? `${when(o.window_start)} to ${when(o.window_end)}` : "none"], ["Price", usd(o.price)],
    ["Pickup instructions", o.pickup_instructions], ["Drop-off instructions", o.dropoff_instructions], ["Recipient's note", o.recipient_note], ["On hold", o.hold_reason], ["Cancelled because", o.cancel_reason]];
  // what should be there by now and is not: said out loud instead of leaving a gap
  const has = (kind: string) => d.photos.some((p) => p.kind === kind), done = ["delivered", "settlement_pending", "settled", "closed"].includes(o.status), left = done || ["picked_up", "in_transit", "arrived_dropoff"].includes(o.status);
  const missing = [left && !has("pickup_photo") && ["Pickup photo", "None was taken. The courier scanned or noted the parcel instead."], done && !has("delivery_photo") && ["Delivery photo", "None was taken."]].filter((x): x is string[] => !!x);
  const places = [...(o.plat && o.plng ? [{ id: "from", kind: "pickup" as const, lat: Number(o.plat), lng: Number(o.plng), title: o.pickup_address, done: left }] : []),
    ...(o.lat && o.lng ? [{ id: "to", kind: "dropoff" as const, lat: Number(o.lat), lng: Number(o.lng), title: o.dropoff_address, done }] : [])];
  const canLabel = (scope.operates || o.mine || scope.photoShops.includes(o.organization_id)) && (d.label || LABEL_STATUSES.includes(o.status));
  const open = d.conflicts.filter((c) => !c.reviewed_at).length;
  return (
    <>
      <PageHeader title={o.ref ?? `Order ${short(o.id)}`} subtitle={`${o.org ? `${o.org} · ` : ""}created ${when(o.created_at)}`}><StatusBadge s={o.status} />{canLabel && <form action={makeLabels}><input type="hidden" name="order" value={o.id} /><input type="hidden" name="from" value={back.href === "/app/customer" ? "customer" : "orders"} /><Button variant="ghost">{d.label ? "Print label again" : "Print label"}</Button></form>}</PageHeader>
      <Flash sp={sp} />
      <p className="mb-4"><a className={a} href={back.href}>{back.label}</a></p>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Proof" className="xl:col-span-2" label="recorded">
          {!d.photos.length && !missing.length && <p className="text-sm text-quiet">No photos yet. They appear here as soon as the courier takes them.</p>}
          <ul className="grid gap-4 sm:grid-cols-2">{d.photos.map((p) => {
            const name = PROOF[p.kind ?? ""] ?? "Photo", src = `/app/orders/photo/${p.id}`;
            return <li key={p.id} className="min-w-0 space-y-2">
              {p.status !== "active" ? <p className="text-sm text-quiet">Deleted at the end of its retention period.</p> : !seesPhotos ? <p className="text-sm text-quiet">On file. Your role cannot open photos.</p>
                : p.content_type === "image/heic" ? <a className={a} href={src}>Open {name.toLowerCase()} (HEIC)</a>
                // eslint-disable-next-line @next/next/no-img-element -- private, per-viewer bytes: the image optimizer must never cache them
                : <a href={src}><img src={src} alt={`${name} for order ${o.ref ?? short(o.id)}`} loading="lazy" className="max-h-80 w-full rounded-xl border border-cloud/10 bg-cloud/5 object-contain" /></a>}
              <div className="flex items-center gap-2 text-sm">{END[p.kind ?? ""] && <StopPicture kind={END[p.kind ?? ""]!} />}<div>{name}<div className="text-xs text-quiet">{when(p.captured_at ?? p.created_at)}</div></div></div>
              {scope.governs && p.status === "active" && <form action={legalHold} className="grid gap-2">
                <input type="hidden" name="order" value={o.id} /><input type="hidden" name="object" value={p.id} /><input type="hidden" name="hold" value={p.legal_hold ? "0" : "1"} />
                <p className="text-xs text-quiet">{p.legal_hold ? `On hold: ${p.legal_hold_reason}` : p.retention_until ? `Kept until ${p.retention_until}.` : "No retention date."}</p>
                <label>{p.legal_hold ? "Why release it" : "Why keep it longer"}<input name="reason" required minLength={10} /></label>
                <div><Button variant="ghost">{p.legal_hold ? "Release hold" : "Place on hold"}</Button></div></form>}
            </li>; })}{missing.map(([name, why]) => <li key={name} className="min-w-0 rounded-xl border border-dashed border-cloud/20 p-4 text-sm">{name}<p className="mt-1 text-xs text-quiet">{why}</p></li>)}</ul>
        </Card>
        <Card title="Details" label="recorded">
          <dl className="space-y-3 text-sm">{facts.filter(([, v]) => v).map(([k, v], i) => <div key={i}><dt className="text-xs text-quiet">{k}</dt><dd className="break-words">{v}</dd></div>)}</dl>
        </Card>
        {places.length > 0 && <Card title="Map" className="xl:col-span-3"><DeliveryMap label="Map of this delivery" points={places} lines={places.length > 1 ? [{ id: o.id, name: "This delivery", points: places.map((p) => [p.lat, p.lng]) }] : []} /></Card>}
        <Card title="History" className="xl:col-span-2" label="recorded">
          <ol className="space-y-3 text-sm">{history.map((h) => <li key={h.k} className="grid gap-x-4 sm:grid-cols-[10rem_1fr]"><span className="text-xs text-quiet sm:pt-0.5">{when(h.at)}</span><span><span className="first-letter:uppercase inline-block">{h.what}</span>{h.why && <span className="text-quiet">: {h.why}</span>}</span></li>)}</ol>
          {!history.length && <p className="text-sm text-quiet">Nothing recorded yet.</p>}
        </Card>
        <div className="min-w-0 space-y-4">
          {d.problems.length > 0 && <Card title="Problems" label="recorded"><ul className="space-y-3 text-sm">{d.problems.map((x) => <li key={x.id}><span className="mr-2">{words(x.kind)}</span><StatusBadge s={x.status} /><div className="text-xs text-quiet">{when(x.created_at)}{x.resolution ? `: ${x.resolution}` : ""}</div></li>)}</ul></Card>}
          {d.feedback.length > 0 && <Card title="Recipient feedback" label="recorded"><ul className="space-y-3 text-sm">{d.feedback.map((x, i) => <li key={i}><Badge tone={x.rating >= 4 ? "good" : "warn"}>{x.rating} of 5</Badge> {x.comment}</li>)}</ul></Card>}
        </div>
        {d.conflicts.length > 0 && <Card title="Late offline updates" className="xl:col-span-3" label="recorded">
          <p className="mb-3 text-sm text-soft">The courier&apos;s phone was offline and sent these after the order had already moved on.</p>
          <Table label="Late offline updates" head={["Recorded on phone", "Courier marked", "Order was", "Result", "Reviewed"]} rows={d.conflicts.map((c) => [when(c.captured_at), words(c.to_status), words(c.from_status), words(c.outcome), c.reviewed_at ? when(c.reviewed_at) : "no"])} />
          {open > 0 && <form action={reviewConflicts} className="mt-3 flex flex-wrap items-end gap-2"><input type="hidden" name="order" value={o.id} /><label className="min-w-60! flex-1">What you checked<input name="note" required minLength={5} /></label><Button variant="ghost">Mark {open} as reviewed</Button></form>}
        </Card>}
      </div>
    </>
  );
}
