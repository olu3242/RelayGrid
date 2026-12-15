import { randomUUID } from "node:crypto";
import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when, Badge } from "../../_ui/ui";
import { createOrder, importCsv, requote, trackingLink, transition } from "./actions";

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
    return { org, orders, onboarding, feedback, canWrite: ["owner", "admin", "dispatcher"].includes(org.role ?? "") };
  });
  if (!data) return <PageHeader title="Deliveries" subtitle="You are not a member of a merchant organization." />;
  const { org, orders, onboarding, feedback, canWrite } = data;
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
            <p className="mt-3 text-xs text-cloud/50">Coordinates are required for pricing until a geocoding provider is connected; orders without them stay in draft (no distance guessing).</p>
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
      </div>
    </>
  );
}
