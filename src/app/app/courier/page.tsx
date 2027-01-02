import { PhotoInput } from "./photo-input";
import { asUser } from "@/server/auth";
import { directionsLink, geocoderFromEnv } from "@/server/adapters/routing";
import { WorkCard } from "../../_ui/work";
import { myWork } from "@/server/services/work";
import { CopyButton } from "../../_ui/share";
import { DeliveryMap } from "../../_ui/map";
import { Badge, Button, Card, Carousel, Flash, PageHeader, Stat, StatusBadge, Table, usd, short, when } from "../../_ui/ui";
import { OfflineSync, type RouteLabel } from "./offline-sync";
import { StopTag } from "../../_ui/stop-picture";
import { readLabel, labelText, stageOf } from "@/domains/labels/label";
import { CannotGoOn, ShareLocation } from "./live";
import { timeWords } from "@/lib/time";
import type { Features } from "@/server/connection-settings";
import { addAvailability, advance, answerAddition, captureEvidence, clearAvailability, openProvider, releaseRoute, reportFailure, respondOffer, saveProfile, screening, shift, verifyPin } from "./actions";

const NEXT: Record<string, string> = { assigned: "arrived_pickup", arrived_pickup: "picked_up", picked_up: "in_transit", in_transit: "arrived_dropoff", arrived_dropoff: "delivered" };
type Econ = { measures?: { binding?: string; est_net_per_engaged_hour_cents?: number; est_net_per_working_hour_incl_attributable_return_cents?: number };
  breakdown?: { loaded_miles?: number; pickup_travel_miles?: number; between_stops_empty_miles?: number; attributable_return_miles?: number;
    merchant_wait_minutes?: number; delivery_service_minutes?: number; courier_expenses_cents?: number } };
type TrueEarnings = { routes: number; guaranteed_gross_cents: number; accrued_pay_cents: number; cancellation_compensation_cents: number; tips_cents_excluded: number;
  vehicle_expenses_cents: number; engaged_minutes: number; working_minutes: number; available_minutes: number; net_per_engaged_hour_cents: number | null;
  net_per_working_hour_cents: number | null; earnings_per_available_hour_cents: number | null; loaded_miles: number; pickup_miles: number;
  between_stops_empty_miles: number; attributable_return_miles: number; merchant_wait_minutes: number; delivery_service_minutes: number };
type Disclosure = { guaranteed_pay_cents: number; total_miles: number; pickup_miles: number; stops: number; est_minutes: number; est_gross_hourly_cents: number; pickup_zones: string[]; dropoff_zones: string[] };

export default async function Courier({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q, s) => ({
    profile: (await q<{ status: string; vehicle_type: string; capacity_parcels: number; max_weight_grams: number; service_radius_miles: string; home_lat: string | null; home_lng: string | null; vehicle_cost_cents_per_mile: number | null; document_status: string; insurance_status: string; verification_source: string }>(
      "select status, vehicle_type, capacity_parcels, max_weight_grams, service_radius_miles, home_lat, home_lng, vehicle_cost_cents_per_mile, document_status, insurance_status, verification_source from public.courier_profiles where user_id = $1", [s.sub]))[0],
    eligibility: (await q<{ e: string[] }>("select public.my_courier_eligibility() e"))[0]?.e ?? [],
    availability: await q<{ id: string; starts: Date; ends: Date }>("select id::text, lower(during) starts, upper(during) ends from public.courier_availability where courier_user_id = $1 and upper(during) > now() order by lower(during)", [s.sub]),
    work: await myWork(q, "courier"),
    offers: await q<{ id: string; route_id: string; disclosure: Disclosure; economics: Econ; expires_at: Date }>("select o.id::text, o.route_id::text, o.disclosure, b.economics, o.expires_at from public.route_offers o join public.my_offer_breakdowns() b on b.offer_id = o.id where o.courier_user_id = $1 and o.status = 'open' and o.expires_at > now() order by o.expires_at", [s.sub]),
    additions: await q<{ id: string; old_pay_cents: number; new_pay_cents: number; added_minutes: number; added_miles: string; pickup: string; dropoff: string; expires_at: Date }>(
      `select a.id::text, a.old_pay_cents, a.new_pay_cents, a.added_minutes, a.added_miles, n->'pickup'->>'address' pickup, n->'dropoff'->>'address' dropoff, a.expires_at from public.route_additions a, lateral public.addition_stops(a.id) n
        where a.courier_user_id = $1 and a.status = 'open' and a.expires_at > now()`, [s.sub]),
    handovers: await q<{ rescue_id: string; new_route_id: string; giving: boolean; other_name: string; other_phone: string | null; place: string; parcels: number; paid_cents: number | null; taken: boolean }>("select * from public.my_handovers()"),
    sharing: (await q<{ r: string; lat: string; lng: string }>("select route_id::text r, lat, lng from public.courier_positions where courier_user_id = $1", [s.sub]))[0] ?? null,
    stops: await q<{ expected_at: Date | null; ready_at: Date | null; ready_note: string | null; running: boolean; route_id: string; seq: number; kind: string; order_id: string; address: string; lat: string; lng: string; done: boolean; planned_eta: Date; status: string; proof_policy: { photo?: boolean; pin?: boolean }; zip: string | null; contact: string | null; phone: string | null; instructions: string | null; recipient_note: string | null; package_count: number; reference: string | null }>(
      `select s.expected_at, y.ready_at, y.note ready_note, r.status = 'in_progress' running, s.route_id::text, s.seq, s.kind, s.order_id::text, s.address, s.lat, s.lng, s.completed_at is not null done, s.planned_eta, o.status, o.proof_policy, o.package_count, o.merchant_reference reference,
              case s.kind when 'pickup' then o.pickup_postal_code else o.dropoff_postal_code end zip,
              case s.kind when 'pickup' then o.pickup_contact_name else o.recipient_name end contact,
              case s.kind when 'pickup' then o.pickup_contact_phone else o.recipient_phone end phone,
              case s.kind when 'pickup' then o.pickup_instructions else o.dropoff_instructions end instructions,
              case s.kind when 'dropoff' then o.recipient_note end recipient_note
         from public.route_stops s join public.routes r on r.id = s.route_id join public.delivery_orders o on o.id = s.order_id and o.route_id = r.id left join public.pickup_readiness y on y.order_id = o.id and s.kind = 'pickup'
        where r.courier_user_id = $1 and r.status in ('assigned','in_progress') order by s.route_id, s.seq`, [s.sub]),
    labels: await q<RouteLabel>('select order_id::text "orderId", fingerprint, packages, pickup, dropoff from public.my_route_labels()'),
    parcels: await q<{ id: string; order_id: string }>(
      `select distinct on (c.order_id) e.id::text, c.order_id::text from public.routes r join public.delivery_orders o on o.route_id = r.id join public.custody_events c on c.order_id = o.id and c.kind = 'pickup_photo'
         join public.evidence_objects e on e.order_id = c.order_id and e.storage_path = c.storage_path and e.status = 'active' and e.content_type <> 'image/heic'
        where r.courier_user_id = $1 and r.status in ('assigned','in_progress') and o.status in ('picked_up','in_transit','arrived_dropoff') order by c.order_id, c.captured_at desc`, [s.sub]),
    payouts: await q<{ id: string; amount_cents: number; status: string; hold_reason: string | null; created_at: Date }>(
      "select id::text, amount_cents, status, hold_reason, created_at from public.payout_instructions where courier_user_id = $1 order by created_at desc limit 10", [s.sub]),
    shifts: await q<{ id: string; starts_at: Date; ends_at: Date; mine: boolean }>(
      `select s.id::text, s.starts_at, s.ends_at, c.id is not null mine from public.courier_shifts s left join public.shift_claims c on c.shift_id = s.id and c.courier_user_id = $1 and c.released_at is null
        where s.ends_at > now() and (c.id is not null or (s.status = 'open' and public.shift_places_left(s.id) > 0)) order by s.starts_at limit 12`, [s.sub]),
    on: (await q<{ f: Features }>("select public.features_on() f"))[0]!.f,
    account: (await q<{ ready: boolean }>("select ready from public.courier_payout_accounts where courier_user_id = $1", [s.sub]))[0] ?? null,
    checks: await q<{ id: string; status: string; expires_on: string | null; consented_at: Date }>(
      "select id::text, status, expires_on::text, consented_at from public.screening_checks where courier_user_id = $1 order by created_at desc limit 3", [s.sub]),
    trueEarnings: (await q<{ e: TrueEarnings }>("select public.courier_true_earnings($1, now() - interval '7 days', now()) e", [s.sub]))[0]?.e ?? null,
    compensation: await q<{ id: string; cause: string; phase: string; amount_cents: number; covered_by: string; created_at: Date }>(
      "select id::text, cause, phase, amount_cents, covered_by, created_at from public.courier_cancellation_compensation where courier_user_id = $1 order by created_at desc limit 5", [s.sub]),
    earnings: await q<{ account_code: string; total: string }>("select account_code, -sum(amount_cents)::bigint total from public.journal_lines where courier_user_id = $1 and account_code in ('2000','2300') group by 1", [s.sub]),
    statement: (await q<{ s: { route_pay_cents: number; tips_cents: number; paid_cents: number; owed_to_fleet_cents: number; balance_owed_cents: number; note: string | null } }>(
      "select public.my_courier_statement((now() at time zone 'America/Chicago')::date - 30, (now() at time zone 'America/Chicago')::date) s"))[0]!.s,
  }));
  const p = d.profile, typed = typeof sp.scan === "string" ? readLabel(sp.scan) : null;
  const earned = (code: string) => Number(d.earnings.find((e) => e.account_code === code)?.total ?? 0);
  const routeIds = [...new Set(d.stops.map((s) => s.route_id))];
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Courier" subtitle="Every offer shows guaranteed pay, miles and time before you accept. Tips are always yours and never count toward minimum pay." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <WorkCard kind="courier" {...d.work} back="/app/courier" blocked={d.eligibility} className="xl:col-span-3" />
        {d.additions.map((x) => <Card key={x.id} title="One more order for your route?" className="xl:col-span-3" label="recorded">
          <p className="text-sm"><span className="font-display text-3xl font-semibold text-accent">{usd(x.new_pay_cents)}</span> for the whole route, {usd(x.new_pay_cents - x.old_pay_cents)} more than now</p>
          <p className="mt-2 text-sm text-soft">About {x.added_minutes} more minutes and {Number(x.added_miles) < 0.05 ? "no extra miles" : `${Number(x.added_miles).toFixed(1)} more miles`}. From {x.pickup} to {x.dropoff}.</p>
          <div className="mt-4 flex flex-wrap gap-2"><form action={answerAddition}>{hidden("id", x.id)}{hidden("answer", "yes")}<Button>Yes, add it</Button></form>
            <form action={answerAddition}>{hidden("id", x.id)}{hidden("answer", "no")}<Button variant="ghost">No, keep my route</Button></form></div>
          <p className="mt-2 text-xs text-quiet">Answer by {when(x.expires_at)}. No answer means no. Saying no never counts against you.</p></Card>)}
        {d.handovers.map((h) => <Card key={h.rescue_id} title={h.giving ? "Hand over your parcels" : "Collect parcels from another courier"} className="xl:col-span-3" label="recorded">
          <p className="text-sm">{h.parcels} parcel(s) at <b>{h.place}</b>. {h.giving && !h.taken ? "We are asking other couriers now. Keep the parcels with you." : <>{h.giving ? "They go to" : "You meet"} {h.other_name}{h.other_phone && <>, <a className="text-accent underline underline-offset-4" href={`tel:${h.other_phone.replace(/[^+\d]/g, "")}`}>{h.other_phone}</a></>}.</>}</p>
          <p className="mt-2 text-sm text-soft">{h.giving ? <>You are paid {usd(h.paid_cents ?? 0)} for this route. When the other courier has scanned every parcel, you are done.</> : "Scan every parcel when you take it. From then on it is yours."}</p>{!h.giving && <div className="mt-3"><CopyButton text={h.place} label="Copy place" /></div>}</Card>)}
        <Card title="Eligibility" fold={!d.eligibility.length} note={d.eligibility.length ? "needs something" : "eligible"} label="recorded">
          {d.eligibility.length === 0 ? <Badge tone="good">eligible for offers</Badge> : <ul className="space-y-1 text-sm text-warn">{d.eligibility.map((e) => <li key={e}>• {e}</li>)}</ul>}
          {p && <p className="mt-3 text-xs text-quiet">Documents {p.document_status} · insurance {p.insurance_status} · source {p.verification_source}{p.verification_source === "synthetic" ? " (local demo only — never counts on hosted)" : ""}</p>}
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Stat label="Pay accrued (unpaid)" value={usd(earned("2000"))} hint="balance on courier payable" />
            <Stat label="Tips owed" value={usd(earned("2300"))} hint="separate from pay" />
          </div>
        </Card>
        <Card title="True earnings · last 7 days" label="recorded">
          {d.trueEarnings && d.trueEarnings.routes > 0 ? (<>
            <div className="grid grid-cols-3 gap-3">
              <Stat label="Net / engaged h" value={d.trueEarnings.net_per_engaged_hour_cents === null ? "—" : usd(d.trueEarnings.net_per_engaged_hour_cents)} hint="pickup + route + waiting" />
              <Stat label="Net / working h" value={d.trueEarnings.net_per_working_hour_cents === null ? "—" : usd(d.trueEarnings.net_per_working_hour_cents)} hint="incl. return travel" />
              <Stat label="Per available h" value={d.trueEarnings.earnings_per_available_hour_cents === null ? "—" : usd(d.trueEarnings.earnings_per_available_hour_cents)} hint="over your availability" />
            </div>
            <p className="mt-3 text-xs text-quiet">{d.trueEarnings.routes} route(s) · guaranteed {usd(d.trueEarnings.guaranteed_gross_cents)} · cancellation compensation {usd(d.trueEarnings.cancellation_compensation_cents)} · vehicle {usd(d.trueEarnings.vehicle_expenses_cents)} · loaded {d.trueEarnings.loaded_miles} mi, to pickup {d.trueEarnings.pickup_miles} mi, return {d.trueEarnings.attributable_return_miles} mi · tips ({usd(d.trueEarnings.tips_cents_excluded)}) are yours and never counted.</p>
          </>) : <p className="text-sm text-quiet">No accepted routes in the last 7 days.</p>}
          {d.compensation.length > 0 && <Table head={["Cancellation", "Phase", "Paid", "Basis"]} rows={d.compensation.map((c) => [c.cause.replaceAll("_", " "), c.phase.replaceAll("_", " "), usd(c.amount_cents), c.covered_by.replaceAll("_", " ")])} />}
        </Card>
        <Card title="Payouts" fold label="simulated">
          <Table head={["Amount", "Status", "Created"]} empty="No payouts yet. Settlement creates them; finance approves each one." rows={d.payouts.map((x) => [usd(x.amount_cents),
            <span key="s"><StatusBadge s={x.status.toLowerCase()} />{x.hold_reason && <div className="text-2xs text-warn">{x.hold_reason}</div>}</span>, when(x.created_at)])} />
          <p className="mt-3 text-sm text-soft" aria-label="Payable statement">Last 30 days: route pay {usd(d.statement.route_pay_cents)} · tips {usd(d.statement.tips_cents)} · paid {usd(d.statement.paid_cents)}
            {d.statement.owed_to_fleet_cents > 0 && <> · paid to your fleet {usd(d.statement.owed_to_fleet_cents)}</>} · owed to you {usd(d.statement.balance_owed_cents)}</p>
          {d.on.payouts_test && (d.account?.ready ? <p className="mt-3 text-sm">Your payout account is ready (test mode).</p>
            : <form action={openProvider} className="mt-3">{hidden("to", "payouts")}<Button>{d.account ? "Finish payout set-up (test)" : "Set up payouts (test)"}</Button><p className="mt-2 text-xs text-quiet">Opens the payment provider&apos;s test page. Use made-up details there, never your real bank account.</p></form>)}
          {d.statement.note && <p className="text-xs text-quiet">{d.statement.note}</p>}
          <p className="mt-2 text-xs text-quiet">A held payout is never cancelled: pay you earned stays owed. Payouts are simulated or in test mode for now (no real money moves).</p>
        </Card>
        <Card title="Screening" fold={!!d.checks.length} label="simulated">
          <Table head={["Status", "Valid until", "Consented"]} empty="No screening on file." rows={d.checks.map((c) => [<StatusBadge key="s" s={c.status.toLowerCase()} />, c.expires_on ?? "—", when(c.consented_at)])} />
          {d.checks[0]?.status === "REQUESTED" || /^(SIMULATED|TEST)/.test(d.checks[0]?.status ?? "")
            ? <div className="mt-3 flex flex-wrap gap-2">{d.on.screening_test && d.checks[0]!.status === "REQUESTED" && <form action={openProvider}>{hidden("to", "screening")}{hidden("id", d.checks[0]!.id)}<Button>Continue screening (test)</Button></form>}
                <form action={screening}>{hidden("op", "withdraw")}{hidden("id", d.checks[0]!.id)}<Button variant="ghost">Withdraw consent</Button></form></div>
            : <form action={screening} className="mt-3 grid gap-2">{hidden("op", "request")}
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="consent" required className="mt-1 w-auto!" /> I consent to a background screening for courier eligibility (consent text v1).</label>
                <Button>Request screening</Button></form>}
          <p className="mt-2 text-xs text-quiet">{d.on.screening_test ? "This is the provider's test page: use made-up details, never your own. A test result is not a background check." : "No screening provider is contracted (BLK-004). Results in the pilot are simulated and never count on a hosted deployment."}</p>
        </Card>
        <Card title="Open offers" className="xl:col-span-2" label="recorded">
          {d.offers.length === 0 && <p className="text-sm text-quiet">{d.work.open ? "No open offers right now. New ones show here." : "No open offers. Start working to get them."}</p>}
          {d.offers.length > 0 && <Carousel label="Open offers">
            {d.offers.map((o) => (
              <div key={o.id} className="glow rounded-xl border border-accent/20 p-4">
                <div className="flex items-baseline justify-between"><span className="font-display text-3xl font-semibold text-accent">{usd(o.disclosure.guaranteed_pay_cents)}</span><span className="text-xs text-quiet">expires {when(o.expires_at)}</span></div>
                <div className="mt-1 text-xs text-quiet">guaranteed + tips · est. {usd(o.disclosure.est_gross_hourly_cents)}/h gross</div>
                <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
                  <div><dt className="text-quiet">Total miles</dt><dd>{o.disclosure.total_miles}</dd></div>
                  <div><dt className="text-quiet">To pickup</dt><dd>{o.disclosure.pickup_miles} mi</dd></div>
                  <div><dt className="text-quiet">Est. time</dt><dd>{o.disclosure.est_minutes} min</dd></div>
                  <div><dt className="text-quiet">Stops</dt><dd>{o.disclosure.stops}</dd></div>
                  <div className="col-span-2"><dt className="text-quiet">Zones</dt><dd>{(o.disclosure.pickup_zones ?? []).join(", ")} → {(o.disclosure.dropoff_zones ?? []).join(", ")}</dd></div>
                </dl>
                {o.economics?.breakdown && (
                  <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-cloud/10 pt-3 text-xs" aria-label="Offer cost breakdown">
                    <div><dt className="text-quiet">Loaded</dt><dd>{o.economics.breakdown.loaded_miles ?? "—"} mi</dd></div>
                    <div><dt className="text-quiet">Empty between stops</dt><dd>{o.economics.breakdown.between_stops_empty_miles ?? "—"} mi</dd></div>
                    <div><dt className="text-quiet">Return (counted)</dt><dd>{o.economics.breakdown.attributable_return_miles ?? "—"} mi</dd></div>
                    <div><dt className="text-quiet">Merchant wait</dt><dd>{o.economics.breakdown.merchant_wait_minutes ?? 0} min</dd></div>
                    <div><dt className="text-quiet">Service</dt><dd>{o.economics.breakdown.delivery_service_minutes ?? "—"} min</dd></div>
                    <div><dt className="text-quiet">Vehicle cost</dt><dd>{usd(o.economics.breakdown.courier_expenses_cents ?? 0)}</dd></div>
                    <div className="col-span-3"><dt className="text-quiet">Est. net</dt><dd>{usd(o.economics.measures?.est_net_per_engaged_hour_cents ?? 0)}/engaged h · {usd(o.economics.measures?.est_net_per_working_hour_incl_attributable_return_cents ?? 0)}/working h incl. return</dd></div>
                  </dl>)}
                <div className="mt-4 flex gap-2">
                  <form action={respondOffer}>{hidden("offer", o.id)}{hidden("decision", "accept")}<Button>Accept</Button></form>
                  <form action={respondOffer} className="flex gap-1">{hidden("offer", o.id)}{hidden("decision", "reject")}<input name="reason" placeholder="reason (optional)" /><Button variant="ghost">Decline</Button></form>
                </div>
              </div>
            ))}
          </Carousel>}
        </Card>
        <div className="xl:col-span-3"><OfflineSync labels={d.labels} required={d.on.label_scan} code={typed ? labelText(typed.code, typed.package) : ""} stops={d.stops.map((s) => ({ orderId: s.order_id, seq: s.seq, kind: s.kind, status: s.status, address: s.address, note: [s.contact, s.phone, s.instructions, s.recipient_note].filter(Boolean).join(" · ") }))} /></div>
        <Card title="Active route" className="xl:col-span-3" label="recorded">
          {routeIds.length === 0 && <p className="text-sm text-quiet">No active route.</p>}
          {routeIds.map((rid) => (
            <div key={rid} className="mb-4">
              <div className="mb-2 flex items-center justify-between text-sm"><span>Route {short(rid)}</span>
                {d.stops.find((s) => s.route_id === rid)!.running ? null : <form action={releaseRoute} className="flex gap-1">{hidden("route", rid)}<input name="reason" placeholder="why release?" required /><Button variant="danger">Release route</Button></form>}</div>
              <div className="mb-4"><DeliveryMap label="Map of your route" points={[...(d.sharing?.r === rid ? [{ id: "me", kind: "courier" as const, lat: Number(d.sharing.lat), lng: Number(d.sharing.lng), title: "You", detail: "the place you shared last" }] : []),
                ...d.stops.filter((s) => s.route_id === rid).map((s) => ({ id: `${s.seq}`, kind: s.kind as "pickup" | "dropoff", n: s.seq, done: s.done, lat: Number(s.lat), lng: Number(s.lng), title: s.address, detail: s.contact ?? undefined }))]}
                lines={[{ id: rid, name: "Your route", points: d.stops.filter((s) => s.route_id === rid).map((s) => [Number(s.lat), Number(s.lng)]) }]} /></div>
              {d.stops.find((s) => s.route_id === rid)!.running && <div className="mb-3 grid gap-3 lg:grid-cols-2">{d.on.live_progress && <ShareLocation route={rid} shared={d.sharing?.r === rid} />}<CannotGoOn route={rid} /></div>}
              <Table head={["#", "Stop", "Address", "ETA", "Order", "Next step", "Evidence"]} rows={d.stops.filter((s) => s.route_id === rid).map((s) => ({ ...s, label: d.labels.find((l) => l.orderId === s.order_id), parcel: d.parcels.find((x) => x.order_id === s.order_id)?.id })).map((s) => [
                s.seq, <div key="k" className="space-y-2"><StopTag kind={s.kind === "pickup" ? "pickup" : "dropoff"} className="size-12" />{s.label && stageOf(s.status) === s.kind && <span className="block text-xs text-soft">{s.label[s.kind as "pickup" | "dropoff"].length} of {s.label.packages} scanned</span>}</div>, <div key="a" className="min-w-56 space-y-1">
                  <div>{s.address}{s.zip && !s.address.includes(s.zip) ? `, ${s.zip}` : ""}</div>
                  <div className="text-xs text-soft">{s.contact && <>{s.contact} · </>}{s.phone && <><a className="text-accent underline underline-offset-4" href={`tel:${s.phone.replace(/[^+\d]/g, "")}`}>{s.phone}</a> · </>}{s.package_count} package(s){s.reference ? ` · ref ${s.reference}` : ""}</div>
                  {s.instructions && <div className="text-xs text-warn">Instructions: {s.instructions}</div>}
                  {s.recipient_note && <div className="text-xs text-warn">Recipient says: {s.recipient_note}</div>}
                  <div className="flex gap-2"><CopyButton text={[s.address, s.zip].filter(Boolean).join(", ")} label="Copy address" />
                    {directionsLink(s.address, s.zip) && <a className="rounded-lg border border-cloud/20 px-2 py-1 text-xs font-semibold hover:bg-cloud/10" href={directionsLink(s.address, s.zip)!} target="_blank" rel="noreferrer">Directions</a>}</div>
                  {s.kind === "dropoff" && s.parcel && <a href={`/app/orders/photo/${s.parcel}`} className="flex items-center gap-2 text-xs text-soft">
                    {/* eslint-disable-next-line @next/next/no-img-element -- private, per-viewer bytes: the image optimizer must never cache them */}
                    <img src={`/app/orders/photo/${s.parcel}`} alt="The parcel, as photographed at pickup" loading="lazy" className="size-20 rounded-lg border border-cloud/15 object-cover" />This is the parcel, as it left the shop</a>}
                  {s.ready_at && ["assigned", "arrived_pickup"].includes(s.status) && <div className="text-xs text-warn">{s.ready_at > new Date() ? `Ready at ${when(s.ready_at)}` : "The shop says it is ready"}{s.ready_note ? `: ${s.ready_note}` : ""}</div>}
                </div>, <span key="eta">{when(d.on.live_progress && s.expected_at ? s.expected_at : s.planned_eta)}{d.on.live_progress && s.expected_at && <span className="block text-xs text-quiet">planned {when(s.planned_eta)}</span>}</span>, <StatusBadge key="st" s={s.status} />,
                NEXT[s.status] && ((s.kind === "pickup" && ["assigned", "arrived_pickup"].includes(s.status)) || (s.kind === "dropoff" && ["picked_up", "in_transit", "arrived_dropoff"].includes(s.status)))
                  ? <form key="n" action={advance}>{hidden("order", s.order_id)}{hidden("to", NEXT[s.status]!)}<Button>{NEXT[s.status]!.replaceAll("_", " ")}</Button></form> : null,
                <div key="e" className="flex min-w-72 flex-col gap-1">
                  {s.kind === "pickup" && s.status === "arrived_pickup" && <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "pickup_photo")}<PhotoInput label={d.on.pickup_photo ? "Pickup photo (needed)" : "Pickup photo"} /><Button variant="ghost">Save pickup photo</Button></form>}
                  {s.kind === "pickup" && s.status === "arrived_pickup" && <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "pickup_scan")}<input name="barcode" placeholder="scan / reference" required /><Button variant="ghost">Scan</Button></form>}
                  {d.on.label_scan && s.label && stageOf(s.status) === s.kind && s.label[s.kind as "pickup" | "dropoff"].length < s.label.packages && <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "label_problem")}{hidden("stage", s.kind)}
                    <input name="note" aria-label="Why the label cannot be read" placeholder="label torn, wet…" required maxLength={200} /><Button variant="ghost">Label cannot be read</Button></form>}
                  {s.kind === "dropoff" && s.status === "arrived_dropoff" && <>
                    <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "delivery_photo")}<PhotoInput label="Delivery photo" /><Button variant="ghost">Photo</Button></form>
                    <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "failed_attempt_photo")}<PhotoInput label="Attempt photo" /><Button variant="ghost">Attempt photo</Button></form>
                    {s.proof_policy?.pin && <form action={verifyPin} className="flex gap-1">{hidden("order", s.order_id)}<input name="pin" inputMode="numeric" placeholder="recipient PIN" required /><Button variant="ghost">Verify</Button></form>}
                    <form action={reportFailure} className="flex gap-1">{hidden("order", s.order_id)}
                      <select name="kind" aria-label="What went wrong">{["recipient_unavailable", "incorrect_address", "damaged_package", "missing_package", "vehicle_breakdown", "failed_proof"].map((k) => <option key={k} value={k}>{k.replaceAll("_", " ")}</option>)}</select>
                      <input name="description" placeholder="what happened" required /><Button variant="danger">Fail</Button></form>
                  </>}
                  {s.kind === "dropoff" && ["failed", "return_required"].includes(s.status) && <>
                    <form action={captureEvidence} className="flex gap-1">{hidden("order", s.order_id)}{hidden("kind", "return_handoff")}<input name="barcode" placeholder="merchant hand-off ref" required /><Button variant="ghost">Hand off</Button></form>
                    {s.status === "return_required" ? <form action={advance}>{hidden("order", s.order_id)}{hidden("to", "returned")}<Button>Mark returned</Button></form>
                      : <span className="text-xs text-quiet">Operations decides what happens next. If you bring the package back, record who took it.</span>}
                  </>}
                </div>,
              ])} />
            </div>
          ))}
        </Card>
        {d.shifts.length > 0 && <Card title="Hours that need couriers" label="recorded">
          <ul className="divide-y divide-cloud/10 text-sm">{d.shifts.map((x) => <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0"><span>{timeWords(x.starts_at, x.ends_at)}{x.mine && <span className="ml-2"><Badge tone="good">yours</Badge></span>}</span>
            {(!x.mine || x.starts_at > new Date()) && <form action={shift}>{hidden("id", x.id)}{hidden("op", x.mine ? "release" : "claim")}<Button variant={x.mine ? "ghost" : "primary"} aria-label={`${x.mine ? "Give back" : "Take"} ${timeWords(x.starts_at, x.ends_at)}`}>{x.mine ? "Give back" : "Take it"}</Button></form>}</li>)}</ul>
          <p className="mt-2 text-xs text-quiet">These are hours when we expect deliveries. They are not a promise of work or pay: you are paid for the routes you accept, and you can decline any offer.</p></Card>}
        <Card title="Plan hours ahead">
          <Table head={["Window", ""]} empty="No upcoming availability." rows={d.availability.map((a) => [<span key="w" className="text-xs">{when(a.starts)} → {when(a.ends)}</span>, <form key="c" action={clearAvailability}>{hidden("id", a.id)}<Button variant="ghost">Remove</Button></form>])} />
          <form action={addAvailability} className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label>Start<input name="start" type="datetime-local" required /></label><label>End<input name="end" type="datetime-local" required /></label>
            <Button className="sm:col-span-2">Add window</Button>
          </form>
        </Card>
        <Card title="Vehicle & profile" fold={!!p} className="xl:col-span-2">
          <form action={saveProfile} className="grid gap-3 md:grid-cols-4">
            <label>Vehicle<select name="vehicle_type" defaultValue={p?.vehicle_type ?? "car"}>{["bike", "cargo_bike", "car", "suv", "van"].map((v) => <option key={v}>{v}</option>)}</select></label>
            <label>Parcels capacity<input name="capacity_parcels" type="number" defaultValue={p?.capacity_parcels ?? 10} /></label>
            <label>Max weight (g)<input name="max_weight_grams" type="number" defaultValue={p?.max_weight_grams ?? 30000} /></label>
            <label>Service radius (mi)<input name="service_radius_miles" type="number" step="0.5" defaultValue={p?.service_radius_miles ?? 10} /></label>
            {geocoderFromEnv() && <>
              <label className="md:col-span-3">Start address (used once to find your starting point, not stored)<input name="home_address" autoComplete="street-address" /></label>
              <label>Start ZIP<input name="home_zip" pattern="\d{5}" autoComplete="postal-code" /></label></>}
            <label>Home lat<input name="home_lat" defaultValue={p?.home_lat ?? ""} /></label>
            <label>Home lng<input name="home_lng" defaultValue={p?.home_lng ?? ""} /></label>
            <label>Your vehicle cost (¢/mi, optional)<input name="vehicle_cost_cents_per_mile" type="number" defaultValue={p?.vehicle_cost_cents_per_mile ?? ""} /></label>
            <div className="flex items-end"><Button>Save</Button></div>
          </form>
        </Card>
      </div>
    </>
  );
}
