import { randomUUID } from "node:crypto";
import { asUser } from "@/server/auth";
import { optional } from "@/server/db";
import type { RoutingConfidence } from "@/server/services/operations";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when, Stat } from "../../_ui/ui";
import { liveMap } from "@/server/services/live-map";
import { DeliveryMap } from "../../_ui/map";
import { WhoIsWorking, WorkCard, type WorkBoard } from "../../_ui/work";
import { myWork } from "@/server/services/work";
import { TimeSelect, type FreeTime } from "../../_ui/times";
import type { Controls } from "../settings/switches";
import { assessReturn, customerRequest, moveRequest, handoverControl, closeDay, dispatch, exceptionAction, housekeeping, decideSuggestion, planRoutes, recoverFailed, rescue, draftReply, respondSupport, routeControl, planCapacity, stopAutomatic } from "./actions";

type Rec = { action: string; requiresHuman: boolean };

const orderLink = (id: string | null, ref?: string | null) => (id ? <a key="order" className="text-accent underline-offset-4 hover:underline" href={`/app/orders/${id}`}>{ref ?? short(id)}</a> : "—");

export const maxDuration = 90;

export default async function Ops({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    handover: (await q<{ id: string; status: string; unavailable_until: Date; ack_due_at: Date | null; checklist: Record<string, { label: string; done: boolean }>; pending_snapshot: Record<string, number | string> }>(
      "select id::text, status, unavailable_until, ack_due_at, checklist, pending_snapshot from public.continuity_handovers where backup_user_id = (select auth.uid()) and status in ('awaiting_acknowledgement','active') order by created_at desc limit 1"))[0] ?? null,
    delegations: (await q<{ r: string }>("select responsibility r from public.continuity_delegations where user_id = (select auth.uid()) and ended_at is null and expires_at > now()")).map((x) => x.r),
    // null = unknown (query failed or no recorded state): never presented as open. Pausing is idempotent, so it stays available.
    intakePaused: (await optional(q, "ops.intake_status", [], (o) => o<{ p: boolean | null }>("select (public.continuity_status() -> 'intake' ->> 'active')::boolean p")))[0]?.p ?? null,
    territories: await q<{ id: string; name: string; ready: number }>(
      "select t.id::text, t.name, (select count(*)::int from public.delivery_orders o where o.territory_id = t.id and o.status = 'ready_for_pickup' and o.route_id is null) ready from public.territories t where t.status in ('pilot','active') or exists (select 1 from public.delivery_orders o where o.territory_id = t.id and o.status = 'ready_for_pickup' and o.route_id is null) order by name"),
    map: await liveMap(q),
    requests: await q<{ id: string; status: string; pickup_address: string; dropoff_address: string; quoted_price_cents: number | null; created_at: Date; recipient_name: string | null }>(
      "select id::text, status, pickup_address, dropoff_address, quoted_price_cents, created_at, recipient_name from public.delivery_orders where customer_user_id is not null and status in ('draft','quoted','confirmed') order by created_at limit 30"),
    routes: await q<{ id: string; status: string; planned_start: Date; total_miles: string; revenue_cents: number; target_courier_pay_cents: number; courier_pay_cents: number | null; orders: number; open_offers: number; economic_status: string; economic_reasons: string[] | null; rc: RoutingConfidence }>(
      `select r.id::text, public.routing_confidence(r.id) rc, r.status, r.planned_start, r.total_miles, m.revenue_cents, r.target_courier_pay_cents, r.courier_pay_cents, r.economic_status, m.reasons economic_reasons,
              (select count(distinct order_id)::int from public.route_stops s where s.route_id = r.id) orders,
              (select count(*)::int from public.route_offers o where o.route_id = r.id and o.status = 'open') open_offers
         from public.routes r join public.route_margins() m on m.route_id = r.id where r.status <> 'cancelled' and r.planned_start > now() - interval '2 days' order by r.planned_start desc limit 30`),
    failed: await q<{ id: string; merchant_reference: string | null; status: string; updated_at: Date; handed_back: boolean; assessed: string[] | null }>(
      `select o.id::text, o.merchant_reference, o.status, o.updated_at,
              exists (select 1 from public.custody_events e where e.order_id = o.id and e.kind = 'return_handoff' and e.route_id = o.route_id) handed_back,
              (select array_agg(a.charge_kind || ': ' || a.decision) from public.return_assessments a where a.order_id = o.id and a.status <> 'superseded') assessed
         from public.delivery_orders o
        where o.status in ('failed','return_required','returned')
           or (o.status in ('ready_for_pickup','planned') and exists (select 1 from public.order_recoveries r where r.order_id = o.id)
               and not exists (select 1 from public.return_assessments a where a.order_id = o.id and a.charge_kind = 'redelivery'))
        order by o.updated_at limit 30`),
    exceptions: await q<{ id: string; kind: string; severity: string; status: string; order_id: string | null; due_at: Date; description: string; recommended_actions: Rec[] | null }>(
      "select id::text, kind, severity, status, order_id::text, due_at, description, recommended_actions from public.exceptions where status in ('open','acknowledged') order by due_at limit 30"),
    closes: await q<{ day: string; closed_at: Date; reconciled: boolean; source: string; metrics: Record<string, unknown> }>(
      "select day::text, closed_at, reconciled, source, metrics from public.operating_day_closes order by day desc limit 7"),
    closeJobs: await q<{ run_key: string; status: string; attempts: number; last_error: string | null }>(
      "select run_key, status, attempts, last_error from public.scheduled_job_runs where job = 'wf20_day_close' and status <> 'succeeded' order by run_key desc limit 5"),
    replan: await q<{ territory_id: string; reasons: string[]; status: string; last_reason_at: Date; result: { created?: number; offered?: number; needsPerson?: { orders: number; reason: string }[] } | null }>(
      "select territory_id::text, reasons, status, last_reason_at, result from public.replan_requests order by last_reason_at desc limit 5"),
    replies: await q<{ id: string; subject: string; body: string }>("select id::text, subject, body from public.agent_actions where kind = 'reply_support' and status = 'pending' and expires_at > now()"),
    drafts: (await q<{ on: boolean }>("select (public.features_on()->>'ai_drafts')::boolean \"on\""))[0]!.on,
    support: await q<{ id: string; category: string; priority: string; status: string; message: string; order_id: string | null; due_at: Date; created_at: Date }>(
      "select id::text, category, priority, status, message, order_id::text, due_at, created_at from public.support_requests where status = 'open' order by due_at limit 30"),
    // one per route and one per area, newest first, and only while there is still something to do
    suggestions: await q<{ id: string; kind: "offer" | "plan"; subject: string; who: string | null; waiting: number; declined: number; at: Date }>(
      `select * from (
         select distinct on (r.id) a.id::text, 'offer' kind, r.id::text subject, case when a.proposal->'recommended'->>0 is not null then coalesce((select nullif(p.display_name, '') from public.profiles p where p.id::text = a.proposal->'recommended'->>0), 'one courier') end who,
                0 waiting, (select count(*)::int from public.route_offers o where o.route_id = r.id and o.status = 'rejected') declined, a.created_at at
           from public.agent_runs a join public.routes r on r.id::text = a.subject_ref
          where a.action = 'dispatch.recommend' and a.status in ('proposed','escalated') and r.status = 'planned'
            and not exists (select 1 from public.agent_run_reviews v where v.run_id = a.id and v.decision = 'rejected')
            and not exists (select 1 from public.agent_run_outcomes x where x.run_id = a.id)
          order by r.id, a.created_at desc) offers
       union all select * from (
         select distinct on (t.id) a.id::text, 'plan', t.name, null, (select count(*)::int from public.delivery_orders w where w.territory_id = t.id and w.status = 'ready_for_pickup' and w.route_id is null), 0, a.created_at
           from public.agent_runs a join public.delivery_orders o on o.id::text = a.subject_ref join public.territories t on t.id = o.territory_id
          where a.action = 'route_plan.propose' and a.status in ('proposed','escalated') and o.status = 'ready_for_pickup' and o.route_id is null
            and not exists (select 1 from public.agent_run_reviews v where v.run_id = a.id and v.decision = 'rejected')
            and not exists (select 1 from public.agent_run_outcomes x where x.run_id = a.id)
          order by t.id, a.created_at desc) plans order by at desc limit 10`),
    auto: (await q<{ c: Controls }>("select public.control_status() c"))[0]!.c,
    times: await q<FreeTime>("select * from public.delivery_time_options(12)"),
    late: await q<{ id: string; ref: string | null; expected_at: Date; promised_at: Date; reason: string; merchant: string; territory: string | null }>(
      "select l.order_id::text id, o.merchant_reference ref, l.expected_at, l.promised_at, l.reason, g.name merchant, o.territory_id::text territory from public.late_risks l join public.delivery_orders o on o.id = l.order_id join public.organizations g on g.id = o.organization_id where l.cleared_at is null order by l.promised_at limit 30"),
    rescues: await q<{ id: string; route: string; first: string; taker: string | null; reason: string; place: string; held: number; status: string; asked: number; at: Date; paid: number }>(
      `select x.id::text, x.new_route_id::text route, coalesce(public.person_name(x.from_courier), 'courier') first, public.person_name(r.courier_user_id) taker, x.reason, coalesce(x.place_address, '') || coalesce(', ' || x.place_postal_code, '') place, x.held, x.status, x.created_at at, x.paid_cents paid,
              (select count(*)::int from public.route_offers o where o.route_id = x.new_route_id and o.status = 'open') asked
         from public.route_rescues x left join public.routes r on r.id = x.new_route_id
        where x.status = 'waiting' or x.created_at > now() - interval '12 hours' order by x.status = 'waiting' desc, x.created_at desc limit 10`),
    waits: await q<{ merchant: string; pickups: number; typical_minutes: number; long_waits: number; repeated: boolean }>("select merchant, pickups, typical_minutes, long_waits, repeated from public.pickup_waits(30) where long_waits > 0 limit 10"),
    joining: await q<{ route: string; pay: number }>("select route_id::text route, new_pay_cents pay from public.route_additions where status = 'open' and expires_at > now()"),
    holds: (await q<{ n: number }>("select count(*)::int n from public.dispatch_holds where status = 'active' and expires_at > now()"))[0]!.n,
    work: (await q<{ b: WorkBoard }>("select public.work_board() b"))[0]!.b,
    duty: await myWork(q, "dispatch"),
    today: (await q<{ d: string }>("select (now() at time zone 'America/Chicago')::date::text d"))[0]!.d,
  }));
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Operations" subtitle="Plan routes under hard constraints, offer them to eligible couriers at floor-safe pay, and work exceptions to resolution." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <WorkCard kind="dispatch" {...d.duty} back="/app/ops" className="xl:col-span-3" />
        {d.suggestions.length > 0 && <Card title="Suggestions" className="xl:col-span-3" label="recorded">
          <ul className="grid gap-3">{d.suggestions.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-cloud/10 pb-3 last:border-0 last:pb-0">
              <div className="min-w-0"><div className="font-medium">{x.kind === "plan" ? `Plan ${x.waiting} waiting order(s) in ${x.subject}` : x.who ? `Offer route ${short(x.subject)} to the next courier` : `Route ${short(x.subject)} still needs a courier`}</div>
                <div className="text-xs text-quiet">{x.kind === "plan" ? "Routes would start in an hour." : x.declined ? `${x.declined} courier(s) declined it.` : "The last offer ran out."}{x.who ? ` Best match: ${x.who}.` : ""} {when(x.at)}</div></div>
              <form action={decideSuggestion} className="flex gap-2">{hidden("run", x.id)}
                <Button name="decision" value="yes">{x.kind === "plan" ? "Plan now" : x.who ? "Offer now" : "Try again"}</Button><Button name="decision" value="no" variant="ghost">Dismiss</Button></form>
            </li>))}</ul>
          <p className="mt-3 text-xs text-quiet">You decide; it then runs with the same checks as the buttons below. Payments and prices are never suggested here.</p>
        </Card>}
        {d.late.length > 0 && <Card title="May be late" className="xl:col-span-3" label="estimate">
          <Table label="May be late" head={["Order", "Merchant", "Promised by", "Now expected", "Why", "Do now"]} rows={d.late.map((x) => [orderLink(x.id, x.ref), x.merchant, when(x.promised_at), when(x.expected_at),
            { no_courier: "No courier yet", not_started: "Courier has not started", running_behind: "Courier is running behind" }[x.reason],
            x.reason === "no_courier" && x.territory ? <form key="p" action={planCapacity}>{hidden("territory", x.territory)}<Button>Plan for free couriers</Button></form> : <span key="p" className="text-xs text-soft">{x.reason === "not_started" ? "Call the courier, or reassign the route below." : "Call the courier. The recipient is told if they get updates."}</span>])} />
          <p className="mt-2 text-xs text-quiet">An order leaves this list once it is expected on time again.</p></Card>}
        <Card title="Map" className="xl:col-span-3" note={d.map.lines.length ? `${d.map.lines.length} ${d.map.lines.length === 1 ? "route" : "routes"}` : undefined}><DeliveryMap label="Map of routes and waiting orders" tall points={d.map.points} lines={d.map.lines} empty="No routes or waiting orders right now." /></Card>
        <WhoIsWorking board={d.work} className="xl:col-span-3" />
        <Card title="Plan" label="recorded">
          {d.auto.on.automatic_dispatch && <div role="status" className="mb-4 rounded-xl border border-accent/30 bg-accent/5 p-3 text-sm">
            <p className="font-semibold">Automatic dispatch is on</p>
            <p className="text-soft">{d.auto.dispatch_block ? `Paused: ${d.auto.dispatch_block}.` : `${d.auto.automatic_offers_last_hour} of ${d.auto.limits.max_offers_per_hour} automatic offers used this hour. Routes above ${usd(d.auto.limits.max_pay_cents)} wait for you.`}</p>
            <form action={stopAutomatic} className="mt-2 flex flex-wrap items-end gap-2"><label className="min-w-40! flex-1">Why stop<input name="reason" required minLength={5} /></label><Button variant="danger">Stop automatic dispatch</Button></form></div>}
          {d.territories.map((t) => (
            <form key={t.id} action={planRoutes} className="mb-3 grid gap-2">
              {hidden("territory", t.id)}
              <Stat label={t.name} value={t.ready} hint="ready orders awaiting a route" />
              <label>Route start in (minutes)<input name="start_in" type="number" defaultValue={60} min={15} max={1440} /></label>
              <div className="flex flex-wrap gap-2"><Button disabled={!t.ready}>Plan routes</Button>
                <Button variant="ghost" formAction={planCapacity} disabled={!t.ready}>Plan for free couriers</Button></div>
            </form>
          ))}
          <p className="text-xs text-quiet">&ldquo;Plan for free couriers&rdquo; (B73) plans only as many routes as couriers will be free within the hour, holds each route for its courier and offers it to them. {d.holds} courier hold(s) active.</p>
          {d.replan.length > 0 && <div className="mt-2 text-xs text-quiet"><div className="font-medium text-soft">Replan requests</div>
            <ul>{d.replan.map((r, i) => <li key={i}>{r.status} · {r.reasons.join(", ")} · {when(r.last_reason_at)}{r.result?.created !== undefined ? ` · ${r.result.created} route(s), ${r.result.offered ?? 0} offered` : ""}{r.result?.needsPerson?.map((x) => ` · ${x.orders} order(s) wait for you: ${x.reason}`)}</li>)}</ul></div>}
          <div className="mt-4 flex flex-wrap gap-2 border-t border-cloud/10 pt-4">
            {[["worker", "Process event queue"], ["expire", "Expire stale offers"], ["late", "Detect late deliveries"], ["recurring", "Generate today's recurring"]].map(([w, l]) => (
              <form key={w} action={housekeeping}>{hidden("what", w!)}<Button variant="ghost">{l}</Button></form>
            ))}
          </div>
        </Card>
        <Card title="Routes" className="xl:col-span-2" label="recorded">
          <Table head={["Route", "Status", "Economics", "Routing", "Start", "Orders", "Miles", "Revenue", "Courier pay", ""]} empty="No routes planned." rows={d.routes.map((r) => [
            short(r.id), <span key="s"><StatusBadge s={r.status} />{d.joining.some((j) => j.route === r.id) && <div className="mt-1 text-xs text-soft">asked to take one more order</div>}</span>,
            <span key="e" title={(r.economic_reasons ?? []).join("; ")}><StatusBadge s={r.economic_status} /></span>,
            <span key="q" className="flex flex-col text-xs" aria-label="Routing confidence" title={r.rc.reasons.join("; ") || r.rc.basis_rule}>
              <span>{r.rc.status === "hold" ? <StatusBadge s="held" /> : null} {r.rc.quality} ±{r.rc.uncertainty_pct}%</span>
              <span className="text-quiet">{r.rc.source}{r.rc.computed_at ? ` · ${when(new Date(r.rc.computed_at))}` : " · unrecorded"}</span>
            </span>, when(r.planned_start), r.orders, Number(r.total_miles).toFixed(1), usd(r.revenue_cents),
            r.courier_pay_cents ? usd(r.courier_pay_cents) : <span key="t" className="text-quiet">target {usd(r.target_courier_pay_cents)}</span>,
            ["planned", "offered"].includes(r.status) ? <div key="d" className="flex min-w-56 flex-col gap-1">
              <form action={dispatch}>{hidden("route", r.id)}<Button variant="ghost">{r.open_offers ? `Re-offer (${r.open_offers} open)` : "Offer"}</Button></form>
              <form action={routeControl} className="flex gap-1">{hidden("route", r.id)}{hidden("op", "cancel")}<input name="reason" placeholder="reason" required minLength={3} aria-label="Cancel reason" /><Button variant="danger">Cancel</Button></form>
            </div>
            : r.status === "assigned" ? <form key="d" action={routeControl} className="flex min-w-56 gap-1">{hidden("route", r.id)}{hidden("op", "reassign")}<input name="reason" placeholder="reason" required minLength={3} aria-label="Reassign reason" /><Button variant="ghost">Reassign</Button></form>
            : r.status === "in_progress" ? <details key="d" className="min-w-56 text-xs"><summary className="cursor-pointer font-semibold text-accent">Courier cannot go on</summary>
              <form action={rescue} className="mt-2 grid gap-2">{hidden("route", r.id)}<label>What happened<input name="reason" required minLength={3} maxLength={500} /></label>
                <label>Meeting place, if not the last stop<input name="address" maxLength={300} placeholder="street address" /></label><label>ZIP<input name="zip" pattern="\d{5}" /></label>
                <Button variant="danger">Hand over to another courier</Button></form></details> : null,
          ])} />
        </Card>
        {d.rescues.length > 0 && <Card title="Routes that were stopped" fold={d.rescues.every((x) => ["nothing_held", "handed_over"].includes(x.status))} note={d.rescues.length} className="xl:col-span-3" label="recorded">
          <Table label="Routes that were stopped" head={["Stopped", "Courier", "Why", "Parcels", "Meeting place", "Now"]} rows={d.rescues.map((x) => [when(x.at), <span key="c">{x.first}<div className="text-xs text-quiet">paid {usd(x.paid)}</div></span>, x.reason, x.held, x.place || "—",
            x.status === "nothing_held" ? "No parcels on board" : x.status === "handed_over" ? `With ${x.taker ?? "another courier"}` : x.taker ? `${x.taker} is on the way to collect` : x.asked ? `${x.asked} courier(s) asked` : <form key="a" action={dispatch}>{hidden("route", x.route)}<span className="mr-2 text-warn">Nobody has said yes</span><Button>Ask again</Button></form>])} />
          <p className="mt-2 text-xs text-quiet">We keep asking until somebody collects the parcels. They cannot go back to the shop&apos;s list: a courier is holding them.</p></Card>}
        {d.waits.length > 0 && <Card title="Long waits at pickup" fold note={d.waits.length} className="xl:col-span-3" label="recorded">
          <Table label="Long waits at pickup" head={["Merchant", "Pickups, 30 days", "Typical wait", "Long waits", ""]} rows={d.waits.map((x) => [x.merchant, x.pickups, `${x.typical_minutes} min`, x.long_waits, x.repeated ? <Badge key="b" tone="warn">happens often</Badge> : ""])} />
          <p className="mt-2 text-xs text-quiet">Long means over the waiting time in the courier pay policy. Talk to a merchant where it happens often.</p></Card>}
        {d.requests.length > 0 && <Card title="Customer requests" className="xl:col-span-3" label="recorded">
          <Table label="Customer requests" head={["Request", "Status", "From", "To", "Price", "Asked", ""]} rows={d.requests.map((o) => [orderLink(o.id), <StatusBadge key="s" s={o.status} />, o.pickup_address, `${o.dropoff_address} (${o.recipient_name ?? "no name"})`, usd(o.quoted_price_cents), when(o.created_at),
            <form key="f" action={customerRequest} className="flex min-w-72 flex-wrap gap-1">{hidden("order", o.id)}
              {o.status === "draft" ? <Button name="op" value="quote" formNoValidate>Quote</Button> : o.status === "quoted" ? <Button name="op" value="confirm" formNoValidate>Confirm</Button> : <Button name="op" value="ready" formNoValidate>Mark ready</Button>}
              <input name="reason" placeholder="why decline" required minLength={3} aria-label="Decline reason" className="w-32" /><Button name="op" value="decline" variant="danger">Decline</Button>
              {o.status === "quoted" && d.times.length > 0 && <><TimeSelect times={d.times} label="Another delivery time" empty="another time…" /><Button formAction={moveRequest} formNoValidate variant="ghost">Move</Button></>}</form>])} />
          <p className="mt-2 text-xs text-quiet">Agree the price with the customer before you confirm: online payment is not enabled in the pilot.</p>
        </Card>}
        {d.failed.length > 0 && <Card title="Failed deliveries — recovery & return billing" className="xl:col-span-3" label="recorded">
          <Table head={["Order", "Status", "Since", "Recovery", "Responsibility (D-020)"]} rows={d.failed.map((o) => [orderLink(o.id, o.merchant_reference), <StatusBadge key="s" s={o.status} />, when(o.updated_at),
            o.status === "failed" ? <form key="r" action={recoverFailed} className="grid min-w-72 gap-1">{hidden("order", o.id)}{hidden("nonce", randomUUID().slice(0, 8))}
              <select name="action" aria-label="Recovery action" defaultValue="return">
                <option value="return">Return to merchant</option><option value="retry_same_route">Retry on same route</option>
                <option value="redeliver" disabled={!o.handed_back}>Redeliver (re-plan)</option><option value="reschedule" disabled={!o.handed_back}>Reschedule</option>
                <option value="replacement_courier" disabled={!o.handed_back}>Replacement courier</option><option value="address_correction" disabled={!o.handed_back}>Address correction</option>
                <option value="alternate_destination" disabled={!o.handed_back}>Alternate destination</option>
              </select>
              <input name="reason" placeholder="reason" required minLength={3} aria-label="Reason" />
              <details><summary className="cursor-pointer text-xs text-quiet">New window / destination</summary>
                <label>Window start<input name="window_start" type="datetime-local" /></label><label>Window end<input name="window_end" type="datetime-local" /></label>
                <input name="dropoff_address" placeholder="new drop-off address" aria-label="New drop-off address" /><input name="dropoff_postal_code" placeholder="ZIP" aria-label="ZIP" />
                <input name="dropoff_lat" placeholder="lat" aria-label="Latitude" /><input name="dropoff_lng" placeholder="lng" aria-label="Longitude" /><input name="recipient_name" placeholder="recipient (alternate)" aria-label="Alternate recipient" />
              </details>
              {!o.handed_back && <span className="text-xs text-quiet">Re-planning unlocks after the courier records the hand-back.</span>}
              <Button variant="ghost">Apply</Button></form>
            : <span key="w" className="text-xs text-quiet">{o.status === "return_required" ? "awaiting courier hand-off" : o.status === "returned" ? "returned" : "awaiting re-planning"}</span>,
            <form key="a" action={assessReturn} className="grid min-w-64 gap-1">{hidden("order", o.id)}{hidden("nonce", randomUUID().slice(0, 8))}
              {(o.assessed ?? []).map((x) => <span key={x} className="text-xs text-quiet">{x.replaceAll("_", " ")}</span>)}
              <select name="kind" aria-label="Charge kind" defaultValue={["ready_for_pickup", "planned"].includes(o.status) ? "redelivery" : "return"}><option value="return">Return</option><option value="redelivery">Redelivery</option></select>
              <select name="responsibility" aria-label="Responsibility" defaultValue="unclear">
                <option value="merchant_wrong_address">A · merchant gave wrong address</option><option value="merchant_requested">B · merchant requested return</option>
                <option value="recipient_unavailable">C · recipient unavailable</option><option value="courier_error">D · courier error</option>
                <option value="platform_failure">E · Ziplogistics failure</option><option value="unclear">F · unclear</option>
              </select>
              <input name="note" placeholder="evidence / note" aria-label="Assessment note" /><Button variant="ghost">Assess</Button></form>])} />
          <p className="mt-2 text-xs text-quiet">Courier pay for the attempt is never withheld. Merchant charges follow D-020 and are posted by finance; unclear or uncontracted cases are held for adjudication.</p>
        </Card>}
        <Card title="Operating-day close (WF20)" fold className="xl:col-span-3" label="recorded">
          <form action={closeDay} className="mb-3 flex flex-wrap items-end gap-2">
            <label>Day<input name="day" type="date" defaultValue={d.today} required /></label>
            <Button disabled={d.closes.some((c) => c.day === d.today)}>Close day</Button>
          </form>
          <Table head={["Day", "Closed", "Source", "Reconciled", "Delivered", "Returns closed", "Unreconciled orders"]} empty="No day has been closed yet." rows={d.closes.map((c) => [c.day, when(c.closed_at), c.source,
            <StatusBadge key="r" s={c.reconciled ? "reconciled" : "unreconciled"} />, String(c.metrics.delivered ?? "—"), String(c.metrics.returns_closed ?? "—"), String(c.metrics.settled_without_revenue ?? "—")])} />
          {d.closeJobs.length > 0 && <Table label="Scheduled close attempts" head={["Day", "Status", "Attempts", "Last error"]} empty="" rows={d.closeJobs.map((j) => [j.run_key, <StatusBadge key="s" s={j.status} />, String(j.attempts), j.last_error ?? "—"])} />}
          <p className="mt-2 text-xs text-quiet">A close runs once per day and records reconciliation. When the schedule is enabled the worker closes each local day at its configured time (WF20 v2, B77); failed attempts retry with backoff and then open a scheduler intervention. Operators can still close a day manually.</p>
        </Card>
        {d.handover && (
          <Card title="Founder handover" className="xl:col-span-3" label="recorded">
            <p className="text-sm text-soft">The founder is unavailable until {when(d.handover.unavailable_until)}. {d.handover.status === "awaiting_acknowledgement" && d.handover.ack_due_at ? `Acknowledge by ${when(d.handover.ack_due_at)}, or new intake is paused automatically.` : "You hold the delegated responsibilities below until then."}</p>
            <ul className="mt-2 space-y-1">{Object.entries(d.handover.checklist).map(([k, v]) => (
              <li key={k} className="flex flex-wrap items-center gap-2 text-sm"><StatusBadge s={v.done ? "done" : "pending"} /> {v.label}
                {!v.done && d.handover!.status === "awaiting_acknowledgement" && <form action={handoverControl}><input type="hidden" name="op" value="item" /><input type="hidden" name="id" value={d.handover!.id} /><input type="hidden" name="item" value={k} /><Button variant="ghost">Mark done</Button></form>}</li>))}</ul>
            {d.handover.status === "awaiting_acknowledgement" && <form action={handoverControl} className="mt-2"><input type="hidden" name="op" value="ack" /><input type="hidden" name="id" value={d.handover.id} /><Button>Acknowledge handover</Button></form>}
            {d.delegations.length > 0 && <p className="mt-2 text-xs text-quiet">Delegated: {d.delegations.join(", ").replaceAll("_", " ")}. Hard stops: no money movement, pricing, payouts, permissions, outreach or hosted changes; call the founder.</p>}
            {d.delegations.includes("intake_control") && d.intakePaused === null && (
              <p role="alert" className="mt-2 text-sm text-warn">Intake status unknown: it could not be loaded. You can still pause new intake; reload before reopening it.</p>)}
            {d.delegations.includes("intake_control") && (
              <form action={handoverControl} className="mt-2 flex flex-wrap items-end gap-2"><input type="hidden" name="op" value="intake" /><input type="hidden" name="pause" value={d.intakePaused ? "0" : "1"} />
                <label className="min-w-60! flex-1">Intake reason<input name="reason" required minLength={5} /></label><Button variant="ghost">{d.intakePaused ? "Reopen intake" : "Pause new intake"}</Button></form>)}
          </Card>
        )}
        <Card title="Support requests" fold={!d.support.length} note={`${d.support.length} open`} className="xl:col-span-3" label="recorded">
          <Table label="Support requests" head={["Asked", "Topic", "Priority", "Order", "Due", "Message", "Reply"]} empty="No open support requests." rows={d.support.map((r) => { const draft = d.replies.find((x) => x.subject === r.id); return [when(r.created_at), r.category.replaceAll("_", " "),
            <StatusBadge key="p" s={r.priority === "urgent" ? "urgent" : "normal"} />, orderLink(r.order_id), <span key="d" className={r.due_at < new Date() ? "text-bad" : ""}>{when(r.due_at)}</span>,
            <span key="m" className="text-soft">{r.message}</span>,
            <form key={`r${draft?.id ?? ""}`} action={respondSupport} className="flex min-w-72 flex-wrap items-end gap-1">{hidden("id", r.id)}{draft && hidden("draft", draft.id)}
              {draft ? <label className="w-full!">Reply, drafted by AI: check it before you send it<textarea name="response" required minLength={5} maxLength={2000} rows={5} defaultValue={draft.body} /></label>
                : <label className="min-w-48! flex-1">Reply<input name="response" required minLength={5} maxLength={2000} /></label>}
              <label className="flex-row! items-center gap-1 text-xs"><input type="checkbox" name="close" className="w-auto!" /> close</label>
              <Button variant="ghost">Send reply</Button>{d.drafts && <Button variant="ghost" formAction={draftReply} formNoValidate aria-label={`${draft ? "New draft" : "Draft a reply"} to: ${r.message.slice(0, 60)}`}>{draft ? "New draft" : "Draft a reply"}</Button>}</form>]; })} />
          <p className="mt-2 text-xs text-quiet">Replies are delivered in the requester&apos;s app only. A request past its deadline (24 h, or 2 h for damaged or missing items) opens a support intervention.</p>
        </Card>
        <Card title="Exceptions" fold={!d.exceptions.length} note={`${d.exceptions.length} open`} className="xl:col-span-3" label="recorded">
          <Table head={["Kind", "Sev", "Status", "Order", "Due", "Description", "Recommended (human approves)", "Actions"]} empty="No open exceptions." rows={d.exceptions.map((x) => [
            x.kind.replaceAll("_", " "), <StatusBadge key="sv" s={x.severity} />, <StatusBadge key="st" s={x.status} />, orderLink(x.order_id), when(x.due_at),
            <span key="de" className="text-soft">{x.description}</span>,
            <ul key="rec" className="text-xs text-soft">{(x.recommended_actions ?? []).map((a, i) => <li key={i}>• {a.action}{a.requiresHuman ? " (human)" : ""}</li>)}</ul>,
            <div key="a" className="flex min-w-64 flex-col gap-1">
              <div className="flex gap-1">
                {x.status === "open" && <form action={exceptionAction}>{hidden("id", x.id)}{hidden("op", "ack")}<Button variant="ghost">Acknowledge</Button></form>}
                <form action={exceptionAction}>{hidden("id", x.id)}{hidden("op", "recommend")}<Button variant="ghost">Recommend</Button></form>
              </div>
              <form action={exceptionAction} className="flex gap-1">{hidden("id", x.id)}{hidden("op", "attempt")}
                <input name="action" placeholder="recovery step" required /><select name="succeeded" aria-label="Did it work?" className="w-24!"><option value="no">failed</option><option value="yes">worked</option></select><Button variant="ghost">Log</Button></form>
              <form action={exceptionAction} className="flex gap-1">{hidden("id", x.id)}{hidden("op", "resolve")}
                <input name="root_cause" placeholder="root cause" required /><input name="resolution" placeholder="resolution" required /><Button>Resolve</Button></form>
            </div>,
          ])} />
        </Card>
      </div>
    </>
  );
}
