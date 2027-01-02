import { LABEL_STATUSES, MAX_LABEL_ORDERS } from "@/domains/labels/label";
import { makeLabels } from "../orders/label-actions";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { asUser } from "@/server/auth";
import { geocoderFromEnv } from "@/server/adapters/routing";
import { myWorkspaces } from "@/server/workspaces";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when, Badge } from "../../_ui/ui";
import { shopMap } from "@/server/services/live-map";
import { DeliveryMap } from "../../_ui/map";
import { toChicagoLocal } from "@/lib/time";
import { TimeSelect, type FreeTime } from "../../_ui/times";
import { channelsReady, type Features } from "@/server/connection-settings";
import { askSupport, closeSupport, contractPause, correctOrder, createOrder, forgetLocation, importCsv, invite, memberControl, moveTime, newPin, pauseRecurring, pickupReady, payInvoice, recipientUpdates, recurringUpdates, requote, revokeInvite, saveRecurring, skipDate, stopTracking, trackingLink, transition } from "./actions";

const NEXT: Record<string, { to: string; label: string }[]> = {
  quoted: [{ to: "confirmed", label: "Confirm" }, { to: "cancelled", label: "Cancel" }],
  confirmed: [{ to: "ready_for_pickup", label: "Mark ready" }, { to: "cancelled", label: "Cancel" }],
  draft: [{ to: "cancelled", label: "Cancel" }],
};
const WAITING = LABEL_STATUSES;                                                // not handed over yet
const CORRECTABLE = ["draft", "quoted", "confirmed", "ready_for_pickup"];
type Location = { id: string; label: string; address: string; postal_code: string; lat: string | null; lng: string | null; contact_name: string | null; contact_phone: string | null; instructions: string | null };
type Editable = { id: string; version: number; status: string; pickup_address: string; pickup_postal_code: string; dropoff_address: string; dropoff_postal_code: string; recipient_name: string | null; recipient_phone: string | null;
  pickup_instructions: string | null; dropoff_instructions: string | null; package_count: number; weight_grams: number | null; window_start: Date | null; window_end: Date | null };

/** B107: who hears about the delivery. The merchant records the recipient's agreement; the recipient can stop it from the tracking page. */
function UpdateFields({ email, sms }: { email?: string | null; sms?: boolean }) {
  const ready = channelsReady();
  return <fieldset className="contents"><legend className="sr-only">Updates for the recipient</legend>
    {ready.email && <label className="md:col-span-2">Recipient email for updates (optional)<input name="updates_email" type="email" autoComplete="off" defaultValue={email ?? ""} /></label>}
    <div className="flex flex-wrap items-center gap-4 md:col-span-2">
      {ready.sms && <label className="flex-row! items-center gap-2"><input type="checkbox" name="updates_sms" defaultChecked={sms} className="w-auto!" />Text updates to their phone</label>}
      <label className="flex-row! items-center gap-2"><input type="checkbox" name="updates_agreed" className="w-auto!" />The recipient agreed to get updates</label></div></fieldset>;
}

export default async function Merchant({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const data = await asUser(async (q, s) => {
    const ws = (await myWorkspaces(q)).filter((w) => w.persona === "merchant");
    const org = ws.find((w) => w.organization_id === sp.org) ?? ws[0];
    if (!org) return null;
    const orders = await q<{ id: string; merchant_reference: string | null; status: string; quoted_price_cents: number | null; dropoff_address: string; window_end: Date | null; created_at: Date; hold_reason: string | null; recipient_note: string | null; pin: boolean }>(
      "select id::text, merchant_reference, status, quoted_price_cents, dropoff_address, window_end, created_at, hold_reason, recipient_note, coalesce((proof_policy->>'pin')::boolean, false) pin from public.delivery_orders where organization_id = $1 order by created_at desc limit 50", [org.organization_id]);
    const map = await shopMap(q, org.organization_id!);
    const onboarding = (await q<{ s: Record<string, boolean> }>("select public.merchant_onboarding_status($1) s", [org.organization_id]))[0]!.s;
    const feedback = await q<{ rating: number; comment: string | null; order_id: string }>("select rating, comment, order_id::text from public.delivery_feedback where organization_id = $1 order by created_at desc limit 5", [org.organization_id]);
    const schedules = await q<{ id: string; name: string; days_of_week: number[]; window_start_local: string; window_end_local: string; starts_on: string; ends_on: string | null; active: boolean; paused_from: string | null; paused_until: string | null; version: number; updates_email: string | null; updates_sms: boolean }>(
      "select id::text, name, days_of_week, window_start_local::text, window_end_local::text, starts_on::text, ends_on::text, active, paused_from::text, paused_until::text, version, updates_email, updates_sms from public.recurring_schedules where organization_id = $1 order by created_at", [org.organization_id]);
    const invoices = ["owner", "admin", "finance"].includes(org.role ?? "") ? await q<{ invoice_id: string; invoice_number: string; total_cents: string; outstanding_cents: string; due_on: string; aging_bucket: string }>(
      "select invoice_id::text, invoice_number, total_cents::text, outstanding_cents::text, due_on::text, aging_bucket from public.merchant_receivables where organization_id = $1 order by period_end desc limit 12", [org.organization_id]) : [];
    const isAdmin = ["owner", "admin"].includes(org.role ?? "");
    const pauses = await q<{ id: string; paused_from: string; paused_until: string | null; reason: string; ended_at: Date | null }>(
      "select id::text, paused_from::text, paused_until::text, reason, ended_at from public.merchant_contract_pauses where organization_id = $1 order by created_at desc limit 10", [org.organization_id]);
    const invitations = isAdmin ? await q<{ id: string; email: string; role: string; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null }>(
      "select id::text, email, role, expires_at, accepted_at, revoked_at from public.invitations where organization_id = $1 order by created_at desc limit 20", [org.organization_id]) : [];
    const members = isAdmin ? await q<{ user_id: string; display_name: string; email: string; role: string; status: string }>(
      "select user_id::text, display_name, email, role, status from public.org_members($1)", [org.organization_id]) : [];
    const canWrite = ["owner", "admin", "dispatcher"].includes(org.role ?? "");
    const locations = canWrite ? await q<Location>("select id::text, label, address, postal_code, lat::text, lng::text, contact_name, contact_phone, instructions from public.organization_locations where organization_id = $1 order by lower(label)", [org.organization_id]) : [];
    const editId = typeof sp.edit === "string" && /^[0-9a-f-]{36}$/.test(sp.edit) ? sp.edit : null;
    const edit = canWrite && editId ? (await q<Editable>(`select id::text, version, status, pickup_address, pickup_postal_code, dropoff_address, dropoff_postal_code, recipient_name, recipient_phone, pickup_instructions,
      dropoff_instructions, package_count, weight_grams, window_start, window_end from public.delivery_orders where id = $1 and organization_id = $2 and status = any($3)`, [editId, org.organization_id, CORRECTABLE]))[0] ?? null : null;
    const skips = await q<{ id: string; on_date: string; reason: string; name: string | null }>(`select o.id::text, o.on_date::text, o.reason, s.name from public.recurring_overrides o left join public.recurring_schedules s on s.id = o.schedule_id
      where o.organization_id = $1 and o.on_date >= (now() at time zone 'America/Chicago')::date order by o.on_date limit 30`, [org.organization_id]);
    const updates = await q<{ subject: string | null; body: string; created_at: Date }>("select subject, body, created_at from public.notifications where recipient_user_id = $1 and channel = 'in_app' order by created_at desc limit 8", [s.sub]);
    const support = await q<{ id: string; category: string; status: string; response: string | null; created_at: Date }>(
      "select id::text, category, status, response, created_at from public.support_requests where requester_user_id = $1 order by created_at desc limit 10", [s.sub]);
    const on = (await q<{ f: Features }>("select public.features_on() f"))[0]!.f;
    const contact = edit && on.customer_updates ? (await q<{ email: string | null; sms: boolean }>("select email, sms from public.recipient_contacts where order_id = $1 and stopped_at is null", [edit.id]))[0] ?? null : null;
    const ready = on.pickup_readiness ? await q<{ id: string; at: Date }>("select p.order_id::text id, p.ready_at at from public.pickup_readiness p join public.delivery_orders o on o.id = p.order_id where o.organization_id = $1 and o.status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup')", [org.organization_id]) : [];
    const waits = (await q<{ pickups: number; typical_minutes: number; long_waits: number; repeated: boolean }>("select pickups, typical_minutes, long_waits, repeated from public.pickup_waits(30) where organization_id = $1", [org.organization_id]))[0] ?? null;
    const times = canWrite && on.delivery_promise ? await q<FreeTime>("select * from public.delivery_time_options(12)") : [];
    return { map, ready, waits, times, on, contact, locations, edit, skips, updates, support, org, orders, onboarding, feedback, schedules, invitations, members, invoices, isAdmin, pauses, canWrite, me: s.sub };
  });
  if (!data) return <PageHeader title="Deliveries" subtitle="You are not a member of a merchant organization." />;
  const { map, ready, waits, times, on, contact, org, orders, onboarding, feedback, schedules, invitations, members, invoices, isAdmin, canWrite, pauses, locations, edit, skips, updates, support, me } = data;
  const from = locations.find((l) => l.id === sp.pickup), to = locations.find((l) => l.id === sp.dropoff);
  const use = (side: "pickup" | "dropoff", id: string) => `/app/merchant?${new URLSearchParams({ org: org.organization_id!, ...(from ? { pickup: from.id } : {}), ...(to ? { dropoff: to.id } : {}), [side]: id })}#new-delivery`;
  const a = "text-sm font-semibold text-accent underline-offset-4 hover:underline";
  const waiting = orders.filter((o) => WAITING.includes(o.status)).slice(0, MAX_LABEL_ORDERS);
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return (
    <>
      <PageHeader title={org.organization_name ?? "Deliveries"} subtitle="Create deliveries, review transparent quotes, and track proof of delivery." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Orders" className="xl:col-span-2" label="recorded" actions={<div className="flex flex-wrap items-center gap-4">{canWrite && waiting.length > 1 && <form action={makeLabels}><input type="hidden" name="from" value="merchant" />{waiting.map((o) => <input key={o.id} type="hidden" name="order" value={o.id} />)}<Button variant="ghost">Print {waiting.length} labels</Button></form>}<Link className={a} href="/app/orders">Search all orders</Link></div>}>
          <Table head={["Ref", "Status", "Price", "Drop-off", "Window end", ""]} rows={orders.map((o) => [
            <a key="r" className="font-mono text-xs text-accent underline-offset-4 hover:underline" href={`/app/orders/${o.id}`}>{o.merchant_reference ?? short(o.id)}</a>,
            <span key="s" className="space-y-1"><StatusBadge s={o.status} />{o.hold_reason && <div className="text-2xs text-warn">{o.hold_reason}</div>}{o.recipient_note && <div className="text-2xs text-quiet">Recipient: {o.recipient_note}</div>}</span>,
            usd(o.quoted_price_cents), <span key="d" className="text-soft">{o.dropoff_address}</span>, when(o.window_end),
            canWrite ? <div key="a" className="flex min-w-64 flex-wrap gap-1">
              {o.status === "draft" && <form action={requote}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">Quote</Button></form>}
              {(NEXT[o.status] ?? []).map((n) => <form key={n.to} action={transition}><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value={n.to} /><input type="hidden" name="reason" value={n.to === "cancelled" ? "merchant cancelled" : ""} /><Button variant={n.to === "cancelled" ? "danger" : "primary"}>{n.label}</Button></form>)}
              {o.status === "quoted" && times.length > 0 && <form action={moveTime} className="flex gap-1"><input type="hidden" name="order" value={o.id} /><TimeSelect times={times} label="Another delivery time" empty="another time…" required /><Button variant="ghost">Book this time</Button></form>}
              {WAITING.includes(o.status) && <form action={makeLabels}><input type="hidden" name="order" value={o.id} /><input type="hidden" name="from" value="merchant" /><Button variant="ghost">Label</Button></form>}
              {on.pickup_readiness && WAITING.includes(o.status) && <form action={pickupReady} className="flex flex-wrap items-center gap-1"><input type="hidden" name="order" value={o.id} />
                <select name="minutes" aria-label="When it is ready" defaultValue="0" className="w-auto!"><option value="0">ready now</option>{[10, 20, 30, 45, 60, 90].map((n) => <option key={n} value={n}>ready in {n} min</option>)}</select><Button variant="ghost">Tell the courier</Button>
                {ready.some((r) => r.id === o.id) && <span className="text-xs text-soft">{ready.find((r) => r.id === o.id)!.at > new Date() ? `you said ${when(ready.find((r) => r.id === o.id)!.at)}` : "you said it is ready"}</span>}</form>}
              {["delivered", "settlement_pending", "settled"].includes(o.status) && <form action={transition} className="flex gap-1"><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value="disputed" /><input name="reason" placeholder="dispute reason" required minLength={10} aria-label="Dispute reason" /><Button variant="ghost">Dispute</Button></form>}
              {!["draft", "quoted", "cancelled"].includes(o.status) && <form action={trackingLink}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">Tracking link</Button></form>}
              {!["draft", "quoted", "cancelled"].includes(o.status) && <form action={stopTracking}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">Turn link off</Button></form>}
              {o.pin && !["draft", "quoted", "cancelled", "delivered", "settlement_pending", "settled", "closed", "returned"].includes(o.status) && <form action={newPin}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">New PIN</Button></form>}
              {CORRECTABLE.includes(o.status) && <a className={`${a} px-2 py-1.5`} href={`/app/merchant?org=${org.organization_id}&edit=${o.id}#correct`}>Correct</a>}
            </div> : null,
          ])} />
        </Card>
        {map.length > 0 && <Card title="Map" className="xl:col-span-2" note={`${map.filter((p) => p.kind === "dropoff").length} under way`}><DeliveryMap label="Map of your open deliveries" points={map} /></Card>}
        <div className="min-w-0 space-y-4">
          <Card title="Updates" label="recorded">
            <ul className="space-y-2 text-sm">{updates.map((n, i) => <li key={i}>{n.subject ?? n.body}<div className="text-xs text-quiet">{when(n.created_at)}</div></li>)}</ul>
            {!updates.length && <p className="text-sm text-quiet">Nothing yet. Order progress and support replies appear here.</p>}
          </Card>
          {waits && waits.long_waits > 0 && <Card title="Waiting at your door" label="recorded"><p className="text-sm">Couriers waited too long at {waits.long_waits} of {waits.pickups} pickups in the last 30 days. A typical wait is {waits.typical_minutes} minutes.</p>
            {waits.repeated && <p className="mt-2 text-sm text-warn">This happens often, and it makes deliveries late.{on.pickup_readiness ? " If a parcel needs longer, say so on the order." : " Please mark an order ready only when it is packed."}</p>}</Card>}
          <Card title="Onboarding" fold={Object.values(onboarding).every(Boolean)} note={`${Object.values(onboarding).filter(Boolean).length} of ${Object.keys(onboarding).length}`} label="recorded">
            <ul className="space-y-1 text-sm">{Object.entries(onboarding).map(([k, v]) => <li key={k} className="flex justify-between"><span className="text-soft">{k.replaceAll("_", " ")}</span><Badge tone={v ? "good" : "muted"}>{v ? "done" : "pending"}</Badge></li>)}</ul>
          </Card>
          {["owner", "admin", "finance"].includes(org.role ?? "") && <Card title="Statement" fold label="recorded">
            <p className="text-sm text-soft">Charges, credits and running balance for this month (CSV). Money is simulated until a processor is certified.</p>
            <a className="mt-2 inline-block text-sm font-semibold text-accent underline-offset-4 hover:underline" href={`/app/merchant/statement?org=${org.organization_id}`}>Download this month&apos;s statement</a>
            <Table label="Invoices" head={["Invoice", "Total", "Outstanding", "Due", "Status"]} empty="No invoices issued yet." rows={invoices.map((i) => [
              <a key="n" className="text-accent underline-offset-4 hover:underline" href={`/app/invoices/${i.invoice_id}`}>{i.invoice_number}</a>, usd(i.total_cents), <div key="o">{usd(i.outstanding_cents)}{on.card_payments_test && Number(i.outstanding_cents) >= 50 && i.aging_bucket !== "void" && <form action={payInvoice} className="mt-1"><input type="hidden" name="invoice" value={i.invoice_id} /><Button aria-label={`Pay ${i.invoice_number} by card (test)`}>Pay by card (test)</Button></form>}</div>,
              i.due_on, <StatusBadge key="s" s={i.aging_bucket} />])} />
            {on.card_payments_test && <p className="mt-2 text-xs text-quiet">Test payments: use the provider&apos;s test card. No real money moves. The invoice shows as paid once the provider confirms it.</p>}
          </Card>}
          <Card title="Recent feedback" fold note={feedback.length} label="recorded">
            <Table head={["Order", "Rating", "Comment"]} empty="No feedback yet." rows={feedback.map((f) => [short(f.order_id), "★".repeat(f.rating), f.comment ?? ""])} />
          </Card>
        </div>
        {edit && (
          <div id="correct" className="xl:col-span-3"><Card title={`Correct order ${short(edit.id)}`}>
            <form key={`${edit.id}-${edit.version}`} action={correctOrder} className="grid gap-3 md:grid-cols-4">
              <input type="hidden" name="order" value={edit.id} /><input type="hidden" name="version" value={edit.version} />
              {(["pickup", "dropoff"] as const).map((side) => { const name = side === "pickup" ? "Pickup" : "Drop-off"; return <div key={side} className="contents">
                <label className="md:col-span-2">{name} address<input name={`${side}_address`} required minLength={5} defaultValue={edit[`${side}_address`]} /></label>
                <label>{name} ZIP<input name={`${side}_postal_code`} required pattern="\d{5}" defaultValue={edit[`${side}_postal_code`]} /></label>
                {geocoderFromEnv() ? <div /> : <div className="grid grid-cols-2 gap-2"><label>New lat<input name={`${side}_lat`} inputMode="decimal" /></label><label>New lng<input name={`${side}_lng`} inputMode="decimal" /></label></div>}
              </div>; })}
              <label>Recipient<input name="recipient_name" required defaultValue={edit.recipient_name ?? ""} /></label>
              <label>Recipient phone<input name="recipient_phone" required defaultValue={edit.recipient_phone ?? ""} /></label>
              <label>Packages<input name="package_count" type="number" min={1} max={50} required defaultValue={edit.package_count} /></label>
              <label>Weight (g)<input name="weight_grams" type="number" min={1} max={45000} defaultValue={edit.weight_grams ?? ""} /></label>
              <label>Window start<input name="window_start" type="datetime-local" defaultValue={toChicagoLocal(edit.window_start)} /></label>
              <label>Window end<input name="window_end" type="datetime-local" defaultValue={toChicagoLocal(edit.window_end)} /></label>
              <label>Pickup instructions<input name="pickup_instructions" maxLength={500} defaultValue={edit.pickup_instructions ?? ""} /></label>
              <label>Drop-off instructions<input name="dropoff_instructions" maxLength={500} defaultValue={edit.dropoff_instructions ?? ""} /></label>
              <div className="flex items-center gap-3 md:col-span-4"><Button>Save correction</Button><a className={a} href={`/app/merchant?org=${org.organization_id}`}>Keep as it was</a></div>
            </form>
            <p className="mt-3 text-xs text-quiet">Names, phone and instructions change at once. Changing an address, window, package count or weight prices the order again, and you confirm the new price.</p>
            {on.customer_updates && <form key={`u-${edit.id}`} action={recipientUpdates} className="mt-4 grid gap-3 border-t border-cloud/10 pt-4 md:grid-cols-4"><input type="hidden" name="order" value={edit.id} />
              <UpdateFields email={contact?.email} sms={contact?.sms} /><div className="flex items-end"><Button variant="ghost">Save updates</Button></div></form>}
          </Card></div>
        )}
        {canWrite && (
          <div id="new-delivery" className="xl:col-span-2"><Card title="New delivery" actions={on.ai_intake && <Link href={`/app/merchant/intake?org=${org.organization_id}`} className="rounded-lg border border-cloud/20 px-3 py-1.5 text-sm font-semibold hover:bg-cloud/10">Fill in from an email, PDF or photo</Link>}>
            <form key={`${from?.id}-${to?.id}`} action={createOrder} className="grid gap-3 md:grid-cols-4">
              <input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="idem" value={`ui-${randomUUID()}`} />
              <label>Reference<input name="merchant_reference" maxLength={80} /></label>
              <label>Service<select name="service_level" defaultValue="standard"><option>standard</option><option>scheduled</option><option>express</option></select></label>
              <label>Packages<input name="package_count" type="number" min={1} max={50} defaultValue={1} /></label>
              <label>Weight (g)<input name="weight_grams" type="number" min={1} max={45000} /></label>
              <label className="md:col-span-2">Pickup address<input name="pickup_address" defaultValue={from?.address ?? ""} required minLength={5} /></label>
              <label>Pickup ZIP<input name="pickup_postal_code" defaultValue={from?.postal_code ?? ""} required pattern="\d{5}" /></label>
              <div className="grid grid-cols-2 gap-2"><label>Lat<input name="pickup_lat" defaultValue={from?.lat ?? ""} inputMode="decimal" /></label><label>Lng<input name="pickup_lng" defaultValue={from?.lng ?? ""} inputMode="decimal" /></label></div>
              <label className="md:col-span-2">Drop-off address<input name="dropoff_address" defaultValue={to?.address ?? ""} required minLength={5} /></label>
              <label>Drop-off ZIP<input name="dropoff_postal_code" defaultValue={to?.postal_code ?? ""} required pattern="\d{5}" /></label>
              <div className="grid grid-cols-2 gap-2"><label>Lat<input name="dropoff_lat" defaultValue={to?.lat ?? ""} inputMode="decimal" /></label><label>Lng<input name="dropoff_lng" defaultValue={to?.lng ?? ""} inputMode="decimal" /></label></div>
              <label>Recipient<input name="recipient_name" defaultValue={to?.contact_name ?? ""} required /></label>
              <label>Recipient phone<input name="recipient_phone" defaultValue={to?.contact_phone ?? ""} required /></label>
              {on.delivery_promise && <label className="md:col-span-2">Delivery time<TimeSelect times={times} label="Delivery time" empty={times.length ? "First free time" : "No time is free in the next three days"} /></label>}
              <label>{on.delivery_promise ? "Or from" : "Window start"}<input name="window_start" type="datetime-local" /></label>
              <label>{on.delivery_promise ? "until" : "Window end"}<input name="window_end" type="datetime-local" /></label>
              <label className="md:col-span-2">Pickup instructions<input name="pickup_instructions" maxLength={500} defaultValue={from?.instructions ?? ""} /></label>
              <label className="md:col-span-2">Drop-off instructions<input name="dropoff_instructions" maxLength={500} defaultValue={to?.instructions ?? ""} /></label>
              <div className="flex flex-wrap gap-4 md:col-span-3">
                <label className="flex-row! items-center gap-2"><input type="checkbox" name="pin" className="w-auto!" />Ask for a PIN at the door</label>
                <label className="flex-row! items-center gap-2"><input type="checkbox" name="remember_pickup" className="w-auto!" />Remember pickup</label>
                <label className="flex-row! items-center gap-2"><input type="checkbox" name="remember_dropoff" className="w-auto!" />Remember drop-off</label>
              </div>
              {on.customer_updates && <UpdateFields />}
              <div className="flex items-end"><Button type="submit">Create & quote</Button></div>
            </form>
            <p className="mt-3 text-xs text-quiet">{geocoderFromEnv() ? "Coordinates are optional: we look the address up. An address we cannot find in its ZIP code stays a draft (no distance guessing)." : "Coordinates are required for pricing until a geocoding provider is connected; orders without them stay in draft (no distance guessing)."}</p>
          </Card></div>
        )}
        {canWrite && (
          <Card title="Address book" fold note={locations.length} label="recorded">
            <Table label="Address book" head={["Address", ""]} empty="No saved addresses. Tick Remember on a delivery to save its pickup or drop-off." rows={locations.map((l) => [
              <span key="l">{l.label}<div className="text-xs text-quiet">{l.address}, {l.postal_code}</div></span>,
              <div key="u" className="flex flex-wrap items-center gap-2"><a className={a} href={use("pickup", l.id)}>Pick up here</a><a className={a} href={use("dropoff", l.id)}>Deliver here</a>
                <form action={forgetLocation}><input type="hidden" name="id" value={l.id} /><Button variant="ghost" aria-label={`Remove ${l.label}`}>Remove</Button></form></div>])} />
          </Card>
        )}
        {canWrite && (
          <Card title="CSV import (all-or-nothing)" fold>
            <form action={importCsv} className="grid gap-3">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label className="grid gap-1 text-sm">CSV file<input type="file" name="file" accept=".csv,text/csv" required /></label>
              <Button type="submit">Validate & import</Button>
            </form>
            <p className="mt-3 text-xs text-quiet">Required columns: merchant_reference, pickup_address, pickup_postal_code, dropoff_address, dropoff_postal_code, recipient_name, recipient_phone. Any invalid row rejects the whole file.</p>
          </Card>
        )}
        {canWrite && (
          <Card title="Recurring deliveries" fold={!schedules.length} note={schedules.length} className="xl:col-span-3" label="recorded">
            <Table head={["Schedule", "Days", "Window", "From", "Until", "Status", ""]} empty="No recurring schedules." rows={schedules.map((r) => [
              `${r.name} (v${r.version})`, r.days_of_week.map((x) => DAYS[x]).join(" "), `${r.window_start_local.slice(0, 5)}–${r.window_end_local.slice(0, 5)}`, r.starts_on, r.ends_on ?? "—",
              <StatusBadge key="s" s={!r.active ? "inactive" : r.paused_from ? "paused" : "active"} />,
              !r.active ? null : r.paused_from ? <form key="p" action={pauseRecurring} className="flex flex-wrap gap-1"><input type="hidden" name="id" value={r.id} /><input type="hidden" name="op" value="resume" />
                <span className="text-xs text-quiet">paused {r.paused_from} → {r.paused_until ?? "until resumed"}</span><Button variant="ghost">Resume</Button></form>
              : <form key="p" action={pauseRecurring} className="flex flex-wrap gap-1"><input type="hidden" name="id" value={r.id} />
                <input name="from" type="date" required aria-label="Pause from" /><input name="until" type="date" aria-label="Pause until" /><input name="reason" placeholder="reason" required minLength={3} aria-label="Pause reason" /><Button variant="ghost">Pause</Button></form>])} />
            <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-accent">New recurring schedule</summary>
              <form action={saveRecurring} className="mt-3 grid gap-3 md:grid-cols-4">
                <input type="hidden" name="org" value={org.organization_id!} />
                <label className="md:col-span-2">Name<input name="name" required minLength={3} maxLength={80} /></label>
                <label>Window start<input name="start" type="time" required defaultValue="09:00" /></label>
                <label>Window end<input name="end" type="time" required defaultValue="12:00" /></label>
                <fieldset className="md:col-span-4 flex flex-wrap gap-3 text-sm"><legend className="mb-1 text-soft">Days</legend>
                  {DAYS.map((x, i) => <label key={x} className="flex items-center gap-1"><input type="checkbox" name="days" value={i} defaultChecked={i >= 1 && i <= 5} className="w-auto!" />{x}</label>)}</fieldset>
                <label>Starts on<input name="starts_on" type="date" required /></label>
                <label>Ends on<input name="ends_on" type="date" /></label>
                <label>Service<select name="service_level" defaultValue="scheduled"><option>standard</option><option>scheduled</option><option>express</option></select></label>
                <label>Packages<input name="package_count" type="number" min={1} max={50} defaultValue={1} /></label>
                <label className="md:col-span-2">Pickup address<input name="pickup_address" required minLength={5} /></label>
                <label>Pickup ZIP<input name="pickup_postal_code" required pattern="\d{5}" /></label>
                <div className="grid grid-cols-2 gap-2"><label>Lat<input name="pickup_lat" inputMode="decimal" /></label><label>Lng<input name="pickup_lng" inputMode="decimal" /></label></div>
                <label className="md:col-span-2">Drop-off address<input name="dropoff_address" required minLength={5} /></label>
                <label>Drop-off ZIP<input name="dropoff_postal_code" required pattern="\d{5}" /></label>
                <div className="grid grid-cols-2 gap-2"><label>Lat<input name="dropoff_lat" inputMode="decimal" /></label><label>Lng<input name="dropoff_lng" inputMode="decimal" /></label></div>
                <label>Recipient<input name="recipient_name" required /></label>
                <label>Recipient phone<input name="recipient_phone" required /></label>
                <div className="flex items-end md:col-span-2"><Button>Save schedule</Button></div>
              </form>
            </details>
            <p className="mt-2 text-xs text-quiet">The worker creates each scheduled order once per day (America/Chicago, holiday overrides honoured). Changing a schedule creates a new version; generated orders keep the version they came from. Each order is priced automatically; you confirm it.</p>
            {on.customer_updates && schedules.some((r) => r.active) && <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-accent">Updates for recipients of a schedule</summary>
              {schedules.filter((r) => r.active).map((r) => <form key={r.id} action={recurringUpdates} className="mt-3 grid gap-3 border-t border-cloud/10 pt-3 md:grid-cols-4"><input type="hidden" name="id" value={r.id} /><p className="font-medium md:col-span-4">{r.name}</p>
                <UpdateFields email={r.updates_email} sms={r.updates_sms} /><div className="flex items-end"><Button variant="ghost" aria-label={`Save updates for ${r.name}`}>Save updates</Button></div></form>)}</details>}
            <h3 className="mt-4 text-sm font-medium text-soft">Dates to skip</h3>
            <Table label="Dates to skip" head={["Date", "Schedule", "Reason", ""]} empty="No dates are skipped." rows={skips.map((x) => [x.on_date, x.name ?? "all schedules", x.reason,
              <form key="c" action={skipDate}><input type="hidden" name="op" value="clear" /><input type="hidden" name="id" value={x.id} /><Button variant="ghost">Undo skip</Button></form>])} />
            <form action={skipDate} className="mt-3 flex flex-wrap items-end gap-2"><input type="hidden" name="org" value={org.organization_id!} />
              <label>Skip on<input name="date" type="date" required /></label>
              <label>Which schedule<select name="schedule"><option value="">all schedules</option>{schedules.filter((r) => r.active).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
              <label className="min-w-48! flex-1">Why skip<input name="reason" required minLength={3} maxLength={200} /></label><Button variant="ghost">Skip date</Button></form>
          </Card>
        )}
        <Card title="Help" fold className="xl:col-span-3" label="recorded">
          <form action={askSupport} className="grid gap-2 md:grid-cols-4">
            <label>About order<select name="order"><option value="">(no specific order)</option>{orders.map((o) => <option key={o.id} value={o.id}>{o.merchant_reference ?? short(o.id)} · {o.status.replaceAll("_", " ")}</option>)}</select></label>
            <label>Topic<select name="category"><option value="delivery_status">Where is a delivery?</option><option value="change_request">Change a delivery</option><option value="damage_or_loss">Damaged or missing</option><option value="billing">Billing</option><option value="other">Something else</option></select></label>
            <label className="md:col-span-2">Message<input name="message" required minLength={10} maxLength={2000} /></label>
            <div className="md:col-span-4"><Button>Ask support</Button></div>
          </form>
          <Table label="My support requests" head={["Asked", "Topic", "Status", "Reply", ""]} empty="No support requests." rows={support.map((r) => [when(r.created_at), r.category.replaceAll("_", " "), <StatusBadge key="s" s={r.status} />, r.response ?? "—",
            r.status === "closed" ? "—" : <form key="c" action={closeSupport}><input type="hidden" name="id" value={r.id} /><Button variant="ghost">Close</Button></form>])} />
        </Card>
        {isAdmin && (
          <Card title="Contract pause" fold={pauses.every((x) => x.ended_at)} className="xl:col-span-3" label="recorded">
            <Table label="Contract pauses" head={["From", "Until", "Reason", "Status", ""]} empty="The contract has never been paused." rows={pauses.map((x) => [x.paused_from, x.paused_until ?? "until ended", x.reason,
              <StatusBadge key="s" s={x.ended_at ? "ended" : "paused"} />,
              x.ended_at ? "—" : <form key="e" action={contractPause}><input type="hidden" name="op" value="end" /><input type="hidden" name="id" value={x.id} /><Button variant="ghost">End pause</Button></form>])} />
            <form action={contractPause} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label>Pause from<input name="from" type="date" required /></label>
              <label>Until (optional)<input name="until" type="date" /></label>
              <label className="min-w-60! flex-1">Reason<input name="reason" required minLength={5} /></label>
              <Button variant="ghost">Pause contract</Button>
            </form>
            <p className="mt-2 text-xs text-quiet">While paused, recurring deliveries are skipped and each skipped date is recorded with your reason. One-off deliveries you create yourself are not blocked.</p>
          </Card>
        )}
        {isAdmin && (
          <Card title="Team" fold note={members.length} className="xl:col-span-3" label="recorded">
            <Table head={["Member", "Email", "Role", "Status", ""]} empty="No members." rows={members.map((m) => [m.display_name, m.email,
              <form key="r" action={memberControl} className="flex items-center gap-1"><input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="user" value={m.user_id} /><input type="hidden" name="op" value="role" />
                <select name="role" defaultValue={m.role} aria-label={`Role for ${m.email}`}>{["owner", "admin", "dispatcher", "finance", "viewer"].map((r) => <option key={r} value={r}>{r}</option>)}</select>
                <Button variant="ghost">Save role</Button></form>,
              <StatusBadge key="s" s={m.status} />,
              m.user_id === me ? "you" : <div key="x" className="flex min-w-72 flex-wrap items-center gap-2"><form action={memberControl} className="flex items-center gap-2"><input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="user" value={m.user_id} /><input type="hidden" name="op" value="status" />
                <input name="reason" required minLength={5} placeholder="reason" aria-label={`Reason for ${m.email}`} className="w-32" /><Button name="status" value={m.status === "active" ? "suspended" : "active"} variant="ghost">{m.status === "active" ? "Suspend" : "Restore"}</Button></form>
              <form action={memberControl}><input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="user" value={m.user_id} /><input type="hidden" name="op" value="remove" /><Button variant="ghost">Remove</Button></form></div>])} />
            <h3 className="mt-4 text-sm font-medium text-soft">Invitations</h3>
            <Table head={["Email", "Role", "Expires", "State", ""]} empty="No invitations yet." rows={invitations.map((i) => [i.email, i.role, when(i.expires_at),
              <StatusBadge key="s" s={i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : new Date(i.expires_at) < new Date() ? "expired" : "pending"} />,
              !i.accepted_at && !i.revoked_at ? <form key="r" action={revokeInvite}><input type="hidden" name="id" value={i.id} /><Button variant="ghost">Revoke</Button></form> : null])} />
            <form action={invite} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label>Email<input name="email" type="email" required /></label>
              <label>Role<select name="role" defaultValue="dispatcher"><option value="admin">admin</option><option value="dispatcher">dispatcher</option><option value="finance">finance</option><option value="viewer">viewer</option></select></label>
              <Button>Invite</Button>
            </form>
            <p className="mt-2 text-xs text-quiet">No email is sent in the pilot. Share the one-time link yourself; it only works for the invited address. The last owner can never be removed.</p>
          </Card>
        )}
      </div>
    </>
  );
}
