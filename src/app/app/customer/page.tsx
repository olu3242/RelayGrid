import { randomUUID } from "node:crypto";
import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when } from "../../_ui/ui";
import { createCustomerOrder, customerTransition, deleteAddress, saveAddress, savePreferences } from "./actions";

export default async function Customer({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q, s) => ({
    orders: await q<{ id: string; status: string; quoted_price_cents: number | null; dropoff_address: string; created_at: Date }>(
      "select id::text, status, quoted_price_cents, dropoff_address, created_at from public.delivery_orders where customer_user_id = $1 order by created_at desc limit 30", [s.sub]),
    addresses: await q<{ id: string; label: string; address: string; postal_code: string; lat: string | null; lng: string | null }>("select id::text, label, address, postal_code, lat, lng from public.customer_addresses order by created_at"),
    prefs: (await q<{ email: boolean; sms: boolean; quiet: { start: string; end: string } | null }>(
      `select c0.email, c0.sms, p.quiet_hours quiet from public.profiles p,
              lateral (select coalesce((select granted from public.notification_consents c where c.user_id = p.id and c.channel = 'email' order by recorded_at desc, id desc limit 1), coalesce((p.notification_prefs->>'email')::boolean, true)) email,
                              coalesce((select granted from public.notification_consents c where c.user_id = p.id and c.channel = 'sms' order by recorded_at desc, id desc limit 1), false) sms) c0
        where p.id = $1`, [s.sub]))[0],
    notes: await q<{ subject: string | null; body: string; created_at: Date }>("select subject, body, created_at from public.notifications order by created_at desc limit 8"),
  }));
  return (
    <>
      <PageHeader title="My deliveries" subtitle="Send a package across town, track it, and keep your addresses handy." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Orders" className="xl:col-span-2" label="recorded">
          <Table head={["Order", "Status", "Price", "To", "Created", ""]} empty="No deliveries yet." rows={d.orders.map((o) => [short(o.id), <StatusBadge key="s" s={o.status} />, usd(o.quoted_price_cents), o.dropoff_address, when(o.created_at),
            ["draft", "quoted", "confirmed"].includes(o.status)
              ? <form key="c" action={customerTransition}><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value="cancelled" /><Button variant="danger">Cancel</Button></form>
              : ["delivered", "settlement_pending", "settled"].includes(o.status)
                ? <form key="c" action={customerTransition} className="flex gap-1"><input type="hidden" name="order" value={o.id} /><input type="hidden" name="to" value="disputed" /><input name="reason" placeholder="what went wrong" minLength={10} required aria-label="Issue description" /><Button variant="ghost">Report issue</Button></form>
                : null])} />
          <p className="mt-2 text-xs text-cloud/45">Cancellation is free before pickup. After delivery, report an issue: a person reviews it and decides any refund.</p>
        </Card>
        <Card title="Updates (in-app)" label="recorded">
          <Table head={["Update", "When"]} empty="No updates." rows={d.notes.map((n, i) => [<span key={i} className="text-xs">{n.subject ?? n.body}</span>, when(n.created_at)])} />
        </Card>
        <Card title="Request a delivery" className="xl:col-span-2">
          <form action={createCustomerOrder} className="grid gap-3 md:grid-cols-4">
            <input type="hidden" name="idem" value={`cust-${randomUUID()}`} />
            <label className="md:col-span-2">Pickup address<input name="pickup_address" required minLength={5} /></label>
            <label>Pickup ZIP<input name="pickup_postal_code" required pattern="\d{5}" /></label>
            <div className="grid grid-cols-2 gap-2"><label>Lat<input name="pickup_lat" /></label><label>Lng<input name="pickup_lng" /></label></div>
            <label className="md:col-span-2">Drop-off address<input name="dropoff_address" required minLength={5} /></label>
            <label>Drop-off ZIP<input name="dropoff_postal_code" required pattern="\d{5}" /></label>
            <div className="grid grid-cols-2 gap-2"><label>Lat<input name="dropoff_lat" /></label><label>Lng<input name="dropoff_lng" /></label></div>
            <label>Recipient<input name="recipient_name" required /></label>
            <label>Recipient phone<input name="recipient_phone" required /></label>
            <div className="flex items-end"><Button>Request quote</Button></div>
          </form>
        </Card>
        <Card title="Notifications">
          <form action={savePreferences} className="grid gap-2 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" name="email" defaultChecked={d.prefs?.email ?? true} className="w-auto!" /> Email updates</label>
            <label className="flex items-center gap-2"><input type="checkbox" name="sms" defaultChecked={d.prefs?.sms ?? false} className="w-auto!" /> Text messages (SMS)</label>
            <div className="grid grid-cols-2 gap-2"><label>Quiet from<input name="quiet_from" type="time" defaultValue={d.prefs?.quiet?.start ?? ""} /></label><label>Quiet until<input name="quiet_until" type="time" defaultValue={d.prefs?.quiet?.end ?? ""} /></label></div>
            <Button>Save preferences</Button>
          </form>
          <p className="mt-2 text-xs text-cloud/45">In-app updates always show here. External email and SMS are not connected in the pilot (no provider), so nothing is sent outside the app yet.</p>
        </Card>
        <Card title="Saved addresses">
          <Table head={["Label", "Address", ""]} empty="No saved addresses." rows={d.addresses.map((a) => [a.label, `${a.address} ${a.postal_code}`, <form key="d" action={deleteAddress}><input type="hidden" name="id" value={a.id} /><Button variant="ghost">Remove</Button></form>])} />
          <form action={saveAddress} className="mt-3 grid grid-cols-2 gap-2">
            <label>Label<input name="label" required maxLength={40} /></label><label>ZIP<input name="postal_code" required pattern="\d{5}" /></label>
            <label className="col-span-2">Address<input name="address" required minLength={5} /></label>
            <Button className="col-span-2">Save address</Button>
          </form>
        </Card>
      </div>
    </>
  );
}
