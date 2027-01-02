import Link from "next/link";
import { asUser } from "@/server/auth";
import { modelFromEnv } from "@/server/adapters/inference";
import type { Features } from "@/server/connection-settings";
import { myWorkspaces } from "@/server/workspaces";
import { MAX_TEXT, type IntakeItem } from "@/domains/ai/intake";
import { Badge, Button, Card, Flash, PageHeader } from "../../../_ui/ui";
import { create, discard, read } from "./actions";

export const maxDuration = 120;

/** A message becomes filled-in order forms. Nothing is booked until the shop has checked each one. */
export default async function Intake({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => {
    const mine = (await myWorkspaces(q)).filter((w) => w.persona === "merchant" && ["owner", "admin", "dispatcher"].includes(w.role ?? "")), org = mine.find((w) => w.organization_id === sp.org) ?? mine[0];
    if (!org) return null;
    return { org, on: (await q<{ f: Features }>("select public.features_on() f"))[0]!.f.ai_intake,
      waiting: await q<{ id: string; source: string; items: (IntakeItem | null)[] }>("select id::text, source, items from public.order_intakes where organization_id = $1 and created_at > now() - interval '7 days' order by created_at", [org.organization_id]),
      shops: await q<{ address: string; postal_code: string }>("select distinct pickup_address address, pickup_postal_code postal_code from public.delivery_orders where organization_id = $1 and created_at > now() - interval '90 days' limit 2", [org.organization_id]) };
  });
  if (!d) return <PageHeader title="Orders from a message" subtitle="Only people who may create orders for a merchant can use this page." />;
  const ready = d.on && !!modelFromEnv().client, org = <input type="hidden" name="org" value={d.org.organization_id!} />;
  const shop = d.shops.length === 1 ? d.shops[0]! : null;                        // one shop, one pickup address: no need to type it each time
  const open = d.waiting.flatMap((w) => w.items.flatMap((o, index) => (o ? [{ o, index, w }] : [])));
  return (
    <>
      <PageHeader title="Orders from a message" subtitle="Paste an email or text, or upload a PDF or photo. You get filled-in forms to check."><Link href={`/app/merchant?org=${d.org.organization_id}`} className="rounded-lg border border-cloud/20 px-3 py-1.5 text-sm font-semibold hover:bg-cloud/10">Back to deliveries</Link></PageHeader>
      <Flash sp={sp} />
      <div className="mx-auto grid max-w-4xl gap-4">
        {open.map(({ o, index, w }, n) => { const pickup = o.pickup_address || shop?.address || "", zip = o.pickup_address ? o.pickup_postal_code : o.pickup_postal_code || shop?.postal_code || "";
          const check = o.check.filter((c) => !(c === "pickup address" && pickup) && !(c === "pickup ZIP" && zip));
          return <Card key={`${w.id}-${index}`} title={`Check order ${n + 1} of ${open.length}`} note={<Badge tone="info">filled in by AI</Badge>}>
            <p className={`mb-3 text-sm ${check.length ? "text-warn" : "text-soft"}`}>{check.length ? `Not found in the message: ${check.join(", ")}. Fill these in.` : "Every needed field was found."}{w.source !== "text" && " Compare the phone number and ZIP codes with the original."}{!o.pickup_address && pickup && " The pickup is your usual address."}</p>
            <form action={create} className="grid gap-3 md:grid-cols-4">{org}<input type="hidden" name="intake" value={w.id} /><input type="hidden" name="index" value={index} />
              <label className="md:col-span-3">Pickup address<input name="pickup_address" defaultValue={pickup} required minLength={5} /></label><label>Pickup ZIP<input name="pickup_postal_code" defaultValue={zip} required pattern="\d{5}" inputMode="numeric" /></label>
              <label className="md:col-span-3">Drop-off address<input name="dropoff_address" defaultValue={o.dropoff_address} required minLength={5} /></label><label>Drop-off ZIP<input name="dropoff_postal_code" defaultValue={o.dropoff_postal_code} required pattern="\d{5}" inputMode="numeric" /></label>
              <label className="md:col-span-2">Recipient<input name="recipient_name" defaultValue={o.recipient_name} required /></label><label className="md:col-span-2">Recipient phone<input name="recipient_phone" defaultValue={o.recipient_phone} required /></label>
              <label>Reference<input name="merchant_reference" defaultValue={o.merchant_reference} maxLength={80} /></label><label>Packages<input name="package_count" type="number" min={1} max={50} defaultValue={o.package_count} /></label>
              <label>Weight (g)<input name="weight_grams" type="number" min={1} max={45000} defaultValue={o.weight_grams || ""} /></label><label>Service<select name="service_level" defaultValue="standard"><option>standard</option><option>scheduled</option><option>express</option></select></label>
              <label className="md:col-span-2">Window start<input name="window_start" type="datetime-local" defaultValue={o.window_start} /></label><label className="md:col-span-2">Window end<input name="window_end" type="datetime-local" defaultValue={o.window_end} /></label>
              <label className="md:col-span-2">Pickup instructions<input name="pickup_instructions" maxLength={500} defaultValue={o.pickup_instructions} /></label><label className="md:col-span-2">Drop-off instructions<input name="dropoff_instructions" maxLength={500} defaultValue={o.dropoff_instructions} /></label>
              <div className="flex gap-3 md:col-span-4"><Button>Create & quote</Button><Button formAction={discard} formNoValidate variant="ghost">Remove</Button></div>
            </form>
          </Card>; })}
        <Card title={open.length ? "Read another message" : "Read a message"} fold={open.length > 0}>
          {ready ? <form action={read} className="grid gap-4">{org}
            <label>Message<textarea name="message" rows={7} maxLength={MAX_TEXT} placeholder="Please collect 2 boxes at our shop and bring them to…" /></label>
            <label>Or a file (PDF, JPEG, PNG or WebP, up to 3 MB)<input type="file" name="file" accept="application/pdf,image/jpeg,image/png,image/webp" /></label>
            <div><Button className="min-h-11">Read orders</Button></div>
            <p className="text-xs text-quiet">An AI company reads the message, with the names, phone numbers and addresses in it. We do not keep the message. The filled-in forms are deleted after 7 days.</p></form>
            : <p className="text-sm text-soft">This is switched off. You can still create orders by hand or from a CSV file on the <Link href={`/app/merchant?org=${d.org.organization_id}`} className="text-accent underline underline-offset-4">deliveries page</Link>.</p>}
        </Card>
      </div>
    </>
  );
}
