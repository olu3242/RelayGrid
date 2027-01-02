import { asUser } from "@/server/auth";
import type { Features } from "@/server/connection-settings";
import { myWorkspaces } from "@/server/workspaces";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { ShowOnce } from "../../_ui/once";
import { endKey, makeKey, saveWebhook, sendAgain, showSecret } from "./actions";

/** B121/B122: how a merchant's shop, till or stock system works with us without anybody typing. */
export default async function Connect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => {
    const mine = (await myWorkspaces(q)).filter((w) => w.persona === "merchant" && ["owner", "admin"].includes(w.role ?? "")), org = mine.find((w) => w.organization_id === sp.org) ?? mine[0];
    if (!org) return null;
    const hook = (await q<{ id: string; url: string; status: string; paused_reason: string | null }>("select id::text, url, status, paused_reason from public.merchant_webhooks where organization_id = $1 and status <> 'removed'", [org.organization_id]))[0] ?? null;
    return { org, hook, on: (await q<{ f: Features }>("select public.features_on() f"))[0]!.f,
      keys: await q<{ id: string; name: string; hint: string; created_at: Date; last_used_at: Date | null }>("select id::text, name, hint, created_at, last_used_at from public.list_api_keys($1)", [org.organization_id]),
      sent: hook ? await q<{ id: string; event: string; order_status: string | null; order_id: string | null; status: string; attempts: number; response_code: number | null; error: string | null; created_at: Date }>(
        "select id::text, event, order_status, order_id::text, status, attempts, response_code, error, created_at from public.webhook_deliveries where webhook_id = $1 order by created_at desc limit 15", [hook.id]) : [] };
  });
  if (!d) return <PageHeader title="Connect your system" subtitle="Only an owner or admin of a merchant can connect its systems." />;
  const org = <input type="hidden" name="org" value={d.org.organization_id!} />, pre = "overflow-x-auto rounded-xl border border-cloud/10 bg-black/30 p-3 text-xs text-soft";
  return (
    <>
      <PageHeader title="Connect your system" subtitle={`Let ${d.org.organization_name ?? "your"} shop or till send deliveries here, and hear back when they arrive.`} />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Keys" label="recorded">
          {!d.on.merchant_api && <p className="mb-3 text-sm text-amber-200/90">Connections are not switched on yet. Ask Ziplogistics to turn them on.</p>}
          <Table label="Keys" head={["Name", "Ends in", "Made", "Last used", ""]} empty="No keys yet." rows={d.keys.map((k) => [k.name, <code key="h">…{k.hint}</code>, when(k.created_at), k.last_used_at ? when(k.last_used_at) : "never",
            <form key="e" action={endKey}>{org}<input type="hidden" name="id" value={k.id} /><Button variant="danger" aria-label={`Turn off ${k.name}`}>Turn off</Button></form>])} />
          {d.on.merchant_api && <div className="mt-4"><ShowOnce action={makeKey} button="Make a key" label="Your new key" note="Copy it now: it is shown only here and only once. Anyone who has it can send orders in your name.">
            {org}<label>What is it for<input name="name" required minLength={2} maxLength={60} placeholder="Web shop" /></label></ShowOnce></div>}
          <p className="mt-3 text-xs text-quiet">A key acts as you, for this merchant only. It stops when your access here ends.</p>
        </Card>
        <Card title="Updates to your system" label="recorded">
          {!d.on.merchant_webhooks && <p className="mb-3 text-sm text-amber-200/90">Updates to your system are not switched on yet.</p>}
          {d.hook && <p className="mb-3 text-sm break-all"><Badge tone={d.hook.status === "active" ? "good" : "warn"}>{d.hook.status}</Badge> {d.hook.url}{d.hook.paused_reason && <span className="mt-1 block text-amber-200/90">{d.hook.paused_reason}</span>}</p>}
          {(d.on.merchant_webhooks || d.hook) && <form action={saveWebhook} className="flex flex-wrap items-end gap-2">{org}<label className="min-w-60! flex-1">Address for updates<input name="url" type="url" defaultValue={d.hook?.url ?? ""} placeholder="https://shop.example.com/relaygrid" /></label><Button>Save address</Button></form>}
          <p className="mt-2 text-xs text-quiet">Each status change is sent once, signed. If your system does not answer, we try again for about a day. Save it empty to stop.</p>
          {d.hook && <div className="mt-4 border-t border-cloud/10 pt-4"><ShowOnce action={showSecret} button="Show signing secret" label="Signing secret" note="Check every update with it, so nobody else can send you a false one. After a change, the old secret keeps working for a day.">
            <input type="hidden" name="id" value={d.hook.id} /><label className="flex-row! items-center gap-2"><input type="checkbox" name="new" className="w-auto!" />Replace it with a new one</label></ShowOnce>
            {(d.hook.status === "paused" || d.sent.some((x) => x.status === "failed")) && <form action={sendAgain} className="mt-3">{org}<input type="hidden" name="id" value={d.hook.id} /><Button variant="ghost">Send again</Button></form>}</div>}
        </Card>
        {d.hook && <Card title="Latest updates" fold className="xl:col-span-2" label="recorded"><Table label="Latest updates" head={["Update", "Order", "Status", "Tries", "Answer", "When"]} empty="Nothing was sent yet." rows={d.sent.map((x) => [
          x.event === "ping" ? "test" : (x.order_status ?? "").replaceAll("_", " "), x.order_id?.slice(0, 8) ?? "—", <StatusBadge key="s" s={x.status} />, x.attempts, x.error ?? x.response_code ?? "—", when(x.created_at)])} /></Card>}
        <Card title="How to send an order" fold={!!d.keys.length} className="xl:col-span-2">
          <pre className={pre} tabIndex={0} aria-label="Example request">{`POST /api/v1/orders
Authorization: Bearer rgk_…
Idempotency-Key: order-1042
Content-Type: application/json

{ "reference": "1042",
  "pickup":  { "address": "100 E Houston St", "zip": "78205" },
  "dropoff": { "address": "1 UTSA Circle", "zip": "78249", "name": "Ana Ruiz", "phone": "+12105550123" },
  "packages": 1,
  "confirm_up_to_cents": 1800,     // books it if the price is $18.00 or less; leave out to get a price only
  "ready": true }                  // the parcel is packed and can be collected`}</pre>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-soft">
            <li>Sending the same Idempotency-Key again never makes a second order.</li>
            <li>The answer holds the order, its price and status, and <code>warnings</code> with the reason when a step was not possible.</li>
            <li><code>GET /api/v1/orders/ID</code> shows one order, <code>GET /api/v1/orders?reference=1042</code> finds it.</li>
            <li><code>POST /api/v1/orders/ID</code> with <code>{`{"action":"confirm","up_to_cents":1800}`}</code>, <code>ready</code>, <code>cancel</code>, <code>move</code> or <code>{`{"action":"pickup","ready_in_minutes":20}`}</code> changes it.</li>
            <li><code>GET /api/v1/times</code> lists delivery times that are still free, and what each does to the price. A wide time is “up to” that much cheaper.</li>
            <li>Updates carry <code>RelayGrid-Signature: t=TIME,v1=CODE</code>. The code is HMAC-SHA256 of <code>TIME.BODY</code> with your signing secret.</li>
          </ul>
        </Card>
      </div>
    </>
  );
}
