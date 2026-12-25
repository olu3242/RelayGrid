import { randomUUID } from "node:crypto";
import { asUser } from "@/server/auth";
import { geocoderFromEnv } from "@/server/adapters/routing";
import { myWorkspaces } from "@/server/workspaces";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when, Badge } from "../../_ui/ui";
import { contractPause, createOrder, importCsv, invite, memberControl, pauseRecurring, requote, revokeInvite, saveRecurring, trackingLink, transition } from "./actions";

const NEXT: Record<string, { to: string; label: string }[]> = {
  quoted: [{ to: "confirmed", label: "Confirm" }, { to: "cancelled", label: "Cancel" }],
  confirmed: [{ to: "ready_for_pickup", label: "Mark ready" }, { to: "cancelled", label: "Cancel" }],
  draft: [{ to: "cancelled", label: "Cancel" }],
};

export default async function Merchant({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const data = await asUser(async (q) => {
    const ws = (await myWorkspaces(q)).filter((w) => w.persona === "merchant");
    const org = ws.find((w) => w.organization_id === sp.org) ?? ws[0];
    if (!org) return null;
    const orders = await q<{ id: string; merchant_reference: string | null; status: string; quoted_price_cents: number | null; dropoff_address: string; window_end: Date | null; created_at: Date; hold_reason: string | null }>(
      "select id::text, merchant_reference, status, quoted_price_cents, dropoff_address, window_end, created_at, hold_reason from public.delivery_orders where organization_id = $1 order by created_at desc limit 50", [org.organization_id]);
    const onboarding = (await q<{ s: Record<string, boolean> }>("select public.merchant_onboarding_status($1) s", [org.organization_id]))[0]!.s;
    const feedback = await q<{ rating: number; comment: string | null; order_id: string }>("select rating, comment, order_id::text from public.delivery_feedback where organization_id = $1 order by created_at desc limit 5", [org.organization_id]);
    const schedules = await q<{ id: string; name: string; days_of_week: number[]; window_start_local: string; window_end_local: string; starts_on: string; ends_on: string | null; active: boolean; paused_from: string | null; paused_until: string | null; version: number }>(
      "select id::text, name, days_of_week, window_start_local::text, window_end_local::text, starts_on::text, ends_on::text, active, paused_from::text, paused_until::text, version from public.recurring_schedules where organization_id = $1 order by created_at", [org.organization_id]);
    const invoices = ["owner", "admin", "finance"].includes(org.role ?? "") ? await q<{ invoice_id: string; invoice_number: string; total_cents: string; outstanding_cents: string; due_on: string; aging_bucket: string }>(
      "select invoice_id::text, invoice_number, total_cents::text, outstanding_cents::text, due_on::text, aging_bucket from public.merchant_receivables where organization_id = $1 order by period_end desc limit 12", [org.organization_id]) : [];
    const isAdmin = ["owner", "admin"].includes(org.role ?? "");
    const pauses = await q<{ id: string; paused_from: string; paused_until: string | null; reason: string; ended_at: Date | null }>(
      "select id::text, paused_from::text, paused_until::text, reason, ended_at from public.merchant_contract_pauses where organization_id = $1 order by created_at desc limit 10", [org.organization_id]);
    const invitations = isAdmin ? await q<{ id: string; email: string; role: string; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null }>(
      "select id::text, email, role, expires_at, accepted_at, revoked_at from public.invitations where organization_id = $1 order by created_at desc limit 20", [org.organization_id]) : [];
    const members = isAdmin ? await q<{ user_id: string; display_name: string; email: string; role: string; status: string }>(
      "select user_id::text, display_name, email, role, status from public.org_members($1)", [org.organization_id]) : [];
    return { org, orders, onboarding, feedback, schedules, invitations, members, invoices, isAdmin, pauses, canWrite: ["owner", "admin", "dispatcher"].includes(org.role ?? "") };
  });
  if (!data) return <PageHeader title="Deliveries" subtitle="You are not a member of a merchant organization." />;
  const { org, orders, onboarding, feedback, schedules, invitations, members, invoices, isAdmin, canWrite, pauses } = data;
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return (
    <>
      <PageHeader title={org.organization_name ?? "Deliveries"} subtitle="Create deliveries, review transparent quotes, and track proof of delivery." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Orders" className="xl:col-span-2" label="recorded">
          <Table head={["Ref", "Status", "Price", "Drop-off", "Window end", ""]} rows={orders.map((o) => [
            <span key="r" className="font-mono text-xs">{o.merchant_reference ?? short(o.id)}</span>,
            <span key="s" className="space-y-1"><StatusBadge s={o.status} />{o.hold_reason && <div className="text-[11px] text-amber-200/70">{o.hold_reason}</div>}</span>,
            usd(o.quoted_price_cents), <span key="d" className="text-cloud/70">{o.dropoff_address}</span>, when(o.window_end),
            canWrite ? <div key="a" className="flex flex-wrap gap-1">
              {o.status === "draft" && <form action={requote}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">Quote</Button></form>}
              {(NEXT[o.status] ?? []).map((n) => <form key={n.to} action={transition}><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value={n.to} /><input type="hidden" name="reason" value={n.to === "cancelled" ? "merchant cancelled" : ""} /><Button variant={n.to === "cancelled" ? "danger" : "primary"}>{n.label}</Button></form>)}
              {["delivered", "settlement_pending", "settled"].includes(o.status) && <form action={transition} className="flex gap-1"><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value="disputed" /><input name="reason" placeholder="dispute reason" required minLength={10} aria-label="Dispute reason" /><Button variant="ghost">Dispute</Button></form>}
              {!["draft", "quoted", "cancelled"].includes(o.status) && <form action={trackingLink}><input type="hidden" name="order" value={o.id} /><Button variant="ghost">Tracking link</Button></form>}
            </div> : null,
          ])} />
        </Card>
        <div className="space-y-4">
          <Card title="Onboarding" label="recorded">
            <ul className="space-y-1 text-sm">{Object.entries(onboarding).map(([k, v]) => <li key={k} className="flex justify-between"><span className="text-cloud/70">{k.replaceAll("_", " ")}</span><Badge tone={v ? "good" : "muted"}>{v ? "done" : "pending"}</Badge></li>)}</ul>
          </Card>
          {["owner", "admin", "finance"].includes(org.role ?? "") && <Card title="Statement" label="recorded">
            <p className="text-sm text-cloud/70">Charges, credits and running balance for this month (CSV). Money is simulated until a processor is certified.</p>
            <a className="mt-2 inline-block text-sm font-semibold text-signal underline-offset-4 hover:underline" href={`/app/merchant/statement?org=${org.organization_id}`}>Download this month&apos;s statement</a>
            <Table label="Invoices" head={["Invoice", "Total", "Outstanding", "Due", "Status"]} empty="No invoices issued yet." rows={invoices.map((i) => [
              <a key="n" className="text-signal underline-offset-4 hover:underline" href={`/app/invoices/${i.invoice_id}`}>{i.invoice_number}</a>, usd(i.total_cents), usd(i.outstanding_cents), i.due_on, <StatusBadge key="s" s={i.aging_bucket} />])} />
          </Card>}
          <Card title="Recent feedback" label="recorded">
            <Table head={["Order", "Rating", "Comment"]} empty="No feedback yet." rows={feedback.map((f) => [short(f.order_id), "★".repeat(f.rating), f.comment ?? ""])} />
          </Card>
        </div>
        {canWrite && (
          <Card title="New delivery" className="xl:col-span-2">
            <form action={createOrder} className="grid gap-3 md:grid-cols-4">
              <input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="idem" value={`ui-${randomUUID()}`} />
              <label>Reference<input name="merchant_reference" maxLength={80} /></label>
              <label>Service<select name="service_level" defaultValue="standard"><option>standard</option><option>scheduled</option><option>express</option></select></label>
              <label>Packages<input name="package_count" type="number" min={1} max={50} defaultValue={1} /></label>
              <label>Weight (g)<input name="weight_grams" type="number" min={1} max={45000} /></label>
              <label className="md:col-span-2">Pickup address<input name="pickup_address" required minLength={5} /></label>
              <label>Pickup ZIP<input name="pickup_postal_code" required pattern="\d{5}" /></label>
              <div className="grid grid-cols-2 gap-2"><label>Lat<input name="pickup_lat" inputMode="decimal" /></label><label>Lng<input name="pickup_lng" inputMode="decimal" /></label></div>
              <label className="md:col-span-2">Drop-off address<input name="dropoff_address" required minLength={5} /></label>
              <label>Drop-off ZIP<input name="dropoff_postal_code" required pattern="\d{5}" /></label>
              <div className="grid grid-cols-2 gap-2"><label>Lat<input name="dropoff_lat" inputMode="decimal" /></label><label>Lng<input name="dropoff_lng" inputMode="decimal" /></label></div>
              <label>Recipient<input name="recipient_name" required /></label>
              <label>Recipient phone<input name="recipient_phone" required /></label>
              <label>Window start<input name="window_start" type="datetime-local" /></label>
              <label>Window end<input name="window_end" type="datetime-local" /></label>
              <label className="md:col-span-3">Drop-off instructions<input name="dropoff_instructions" maxLength={500} /></label>
              <div className="flex items-end"><Button type="submit">Create & quote</Button></div>
            </form>
            <p className="mt-3 text-xs text-cloud/50">{geocoderFromEnv() ? "Coordinates are optional: we look the address up. An address we cannot find in its ZIP code stays a draft (no distance guessing)." : "Coordinates are required for pricing until a geocoding provider is connected; orders without them stay in draft (no distance guessing)."}</p>
          </Card>
        )}
        {canWrite && (
          <Card title="CSV import (all-or-nothing)">
            <form action={importCsv} className="grid gap-3">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label className="grid gap-1 text-sm">CSV file<input type="file" name="file" accept=".csv,text/csv" required /></label>
              <Button type="submit">Validate & import</Button>
            </form>
            <p className="mt-3 text-xs text-cloud/50">Required columns: merchant_reference, pickup_address, pickup_postal_code, dropoff_address, dropoff_postal_code, recipient_name, recipient_phone. Any invalid row rejects the whole file.</p>
          </Card>
        )}
        {canWrite && (
          <Card title="Recurring deliveries" className="xl:col-span-3" label="recorded">
            <Table head={["Schedule", "Days", "Window", "From", "Until", "Status", ""]} empty="No recurring schedules." rows={schedules.map((r) => [
              `${r.name} (v${r.version})`, r.days_of_week.map((x) => DAYS[x]).join(" "), `${r.window_start_local.slice(0, 5)}–${r.window_end_local.slice(0, 5)}`, r.starts_on, r.ends_on ?? "—",
              <StatusBadge key="s" s={!r.active ? "inactive" : r.paused_from ? "paused" : "active"} />,
              !r.active ? null : r.paused_from ? <form key="p" action={pauseRecurring} className="flex flex-wrap gap-1"><input type="hidden" name="id" value={r.id} /><input type="hidden" name="op" value="resume" />
                <span className="text-xs text-cloud/60">paused {r.paused_from} → {r.paused_until ?? "until resumed"}</span><Button variant="ghost">Resume</Button></form>
              : <form key="p" action={pauseRecurring} className="flex flex-wrap gap-1"><input type="hidden" name="id" value={r.id} />
                <input name="from" type="date" required aria-label="Pause from" /><input name="until" type="date" aria-label="Pause until" /><input name="reason" placeholder="reason" required minLength={3} aria-label="Pause reason" /><Button variant="ghost">Pause</Button></form>])} />
            <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-signal">New recurring schedule</summary>
              <form action={saveRecurring} className="mt-3 grid gap-3 md:grid-cols-4">
                <input type="hidden" name="org" value={org.organization_id!} />
                <label className="md:col-span-2">Name<input name="name" required minLength={3} maxLength={80} /></label>
                <label>Window start<input name="start" type="time" required defaultValue="09:00" /></label>
                <label>Window end<input name="end" type="time" required defaultValue="12:00" /></label>
                <fieldset className="md:col-span-4 flex flex-wrap gap-3 text-sm"><legend className="mb-1 text-cloud/70">Days</legend>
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
            <p className="mt-2 text-xs text-cloud/45">The worker creates each scheduled order once per day (America/Chicago, holiday overrides honoured). Changing a schedule creates a new version; generated orders keep the version they came from.</p>
          </Card>
        )}
        {isAdmin && (
          <Card title="Contract pause" className="xl:col-span-3" label="recorded">
            <Table label="Contract pauses" head={["From", "Until", "Reason", "Status", ""]} empty="The contract has never been paused." rows={pauses.map((x) => [x.paused_from, x.paused_until ?? "until ended", x.reason,
              <StatusBadge key="s" s={x.ended_at ? "ended" : "paused"} />,
              x.ended_at ? "—" : <form key="e" action={contractPause}><input type="hidden" name="op" value="end" /><input type="hidden" name="id" value={x.id} /><Button variant="ghost">End pause</Button></form>])} />
            <form action={contractPause} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label>Pause from<input name="from" type="date" required /></label>
              <label>Until (optional)<input name="until" type="date" /></label>
              <label className="min-w-60 flex-1">Reason<input name="reason" required minLength={5} /></label>
              <Button variant="ghost">Pause contract</Button>
            </form>
            <p className="mt-2 text-xs text-cloud/45">While paused, recurring deliveries are skipped and each skipped date is recorded with your reason. One-off deliveries you create yourself are not blocked.</p>
          </Card>
        )}
        {isAdmin && (
          <Card title="Team" className="xl:col-span-3" label="recorded">
            <Table head={["Member", "Email", "Role", "Status", ""]} empty="No members." rows={members.map((m) => [m.display_name, m.email,
              <form key="r" action={memberControl} className="flex items-center gap-1"><input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="user" value={m.user_id} /><input type="hidden" name="op" value="role" />
                <select name="role" defaultValue={m.role} aria-label={`Role for ${m.email}`}>{["owner", "admin", "dispatcher", "finance", "viewer"].map((r) => <option key={r} value={r}>{r}</option>)}</select>
                <Button variant="ghost">Save role</Button></form>,
              <StatusBadge key="s" s={m.status} />,
              <form key="x" action={memberControl}><input type="hidden" name="org" value={org.organization_id!} /><input type="hidden" name="user" value={m.user_id} /><input type="hidden" name="op" value="remove" /><Button variant="ghost">Remove</Button></form>])} />
            <h3 className="mt-4 text-sm font-medium text-cloud/70">Invitations</h3>
            <Table head={["Email", "Role", "Expires", "State", ""]} empty="No invitations yet." rows={invitations.map((i) => [i.email, i.role, when(i.expires_at),
              <StatusBadge key="s" s={i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : new Date(i.expires_at) < new Date() ? "expired" : "pending"} />,
              !i.accepted_at && !i.revoked_at ? <form key="r" action={revokeInvite}><input type="hidden" name="id" value={i.id} /><Button variant="ghost">Revoke</Button></form> : null])} />
            <form action={invite} className="mt-3 flex flex-wrap items-end gap-2">
              <input type="hidden" name="org" value={org.organization_id!} />
              <label>Email<input name="email" type="email" required /></label>
              <label>Role<select name="role" defaultValue="dispatcher"><option value="admin">admin</option><option value="dispatcher">dispatcher</option><option value="finance">finance</option><option value="viewer">viewer</option></select></label>
              <Button>Invite</Button>
            </form>
            <p className="mt-2 text-xs text-cloud/45">No email is sent in the pilot. Share the one-time link yourself; it only works for the invited address. The last owner can never be removed.</p>
          </Card>
        )}
      </div>
    </>
  );
}
