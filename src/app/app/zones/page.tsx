import { asUser } from "@/server/auth";
import { deliveriesFor, hoursOpen, perOpenHour } from "@/domains/network/zone";
import type { MapPoint } from "@/lib/map";
import { DeliveryMap } from "../../_ui/map";
import { Badge, Button, Card, Flash, PageHeader, usd } from "../../_ui/ui";
import { addProposed, openZone, pauseZone, saveQuote, saveZone } from "./actions";

interface Plan { phase: number; focus: string | null; center_lat: number | null; center_lng: number | null; max_miles: number; opens: string; closes: string; max_orders_per_day: number; goal_orders_per_day: number; anchors_needed: number; prospects_goal: number; contribution_cents: number; overhead_cents: number }
interface Zone { id: string; name: string; status: "open" | "paused" | "planned"; zips: string[]; plan: Plan | null; prospects: number; anchors: number; promised_per_day: number; orders_today: number; waiting: number; average_price_cents: number | null;
  quote: { provider: string; price_cents: number; per_day: number; valid_until: string; note: string | null; valid: boolean } | null }
const TONE = { open: "good", paused: "warn", planned: "muted" } as const;
const clock = (t: string) => new Date(`2000-01-01T${t.slice(0, 5)}:00Z`).toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" });

function Form({ z }: { z?: Zone }) {
  const p = z?.plan, n = (name: string, label: string, value: number, more: object = {}) => <label>{label}<input name={name} type="number" required defaultValue={value} min={0} {...more} /></label>;
  return (
    <form action={saveZone} className="mt-3 grid grid-cols-2 gap-3">{z && <input type="hidden" name="zone" value={z.id} />}
      <label className="col-span-2">Name<input name="name" required minLength={2} maxLength={80} defaultValue={z?.name} /></label>
      <label className="col-span-2">ZIP codes<input name="zips" required defaultValue={z?.zips.join(", ")} placeholder="78229, 78240" /></label>
      <label className="col-span-2">Merchants to look for<input name="focus" maxLength={200} defaultValue={p?.focus ?? ""} /></label>
      <label>Opens<input name="opens" type="time" required defaultValue={p?.opens.slice(0, 5) ?? "10:00"} /></label><label>Closes<input name="closes" type="time" required defaultValue={p?.closes.slice(0, 5) ?? "15:00"} /></label>
      {n("max_miles", "Longest delivery (road miles)", p?.max_miles ?? 5, { min: 1, max: 30, step: 0.5 })}{n("phase", "Phase", p?.phase ?? 3, { min: 1, max: 9 })}
      {n("goal_orders_per_day", "Goal, orders a day", p?.goal_orders_per_day ?? 25, { min: 1 })}{n("max_orders_per_day", "Most orders a day", p?.max_orders_per_day ?? 50, { min: 1 })}
      {n("anchors_needed", "Anchor merchants needed", p?.anchors_needed ?? 3)}{n("prospects_goal", "Merchants to talk to", p?.prospects_goal ?? 20)}
      {n("contribution", "Left per delivery ($)", (p?.contribution_cents ?? 500) / 100, { step: 0.01 })}{n("overhead", "Fixed cost a day ($)", (p?.overhead_cents ?? 2500) / 100, { step: 0.01 })}
      <div className="col-span-2"><Button>Save zone</Button></div>
    </form>
  );
}
const Check = ({ ok, children }: { ok: boolean; children: React.ReactNode }) => <li className="flex gap-2"><span aria-hidden="true" className={`font-bold ${ok ? "text-signal" : "text-warn"}`}>{ok ? "✓" : "○"}</span><span><span className="sr-only">{ok ? "Done: " : "Missing: "}</span>{children}</span></li>;
const more = "cursor-pointer py-1 text-sm font-semibold text-accent";

/** Where we deliver. One small zone at a time: its hours, longest distance and daily limit hold for every order in it. */
export default async function Zones({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { zones, role } = await asUser(async (q) => ({
    zones: (await q<{ z: Zone[] }>("select public.zone_board() z"))[0]!.z,
    role: (await q<{ r: string[] }>("select coalesce(array_agg(m.role), '{}') r from public.organization_memberships m join public.organizations g on g.id = m.organization_id where m.user_id = (select auth.uid()) and g.kind = 'platform' and m.status = 'active'"))[0]!.r,
  }));
  const owner = role.includes("owner"), writer = owner || role.includes("admin"), open = zones.filter((z) => z.status === "open");
  const points = zones.flatMap((z): MapPoint[] => (z.plan?.center_lat && z.plan.center_lng ? [{ id: z.id, kind: "zone", n: z.plan.phase, lat: z.plan.center_lat, lng: z.plan.center_lng, title: z.name, detail: `${z.status}, phase ${z.plan.phase}, ZIP ${z.zips.join(", ")}` }] : []));
  return (
    <>
      <PageHeader title="Delivery zones" subtitle={open.length ? `Open now: ${open.map((z) => z.name).join(", ")}.` : "No zone is open: nobody can order."} />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Map"><div className="max-w-xl"><DeliveryMap label="Map of delivery zones" points={points} empty="No zone has a place on the map." /></div>{/* not wider: the map of the city ends, and a wide, low frame could not show every zone */}
         
          <p className="mt-2 text-xs text-quiet">A pin is about the middle of a zone; its number is the phase. Which orders a zone takes depends on its ZIP codes and the distance.</p></Card>
        {zones.map((z) => {
          const p = z.plan, h = p ? hoursOpen(p.opens, p.closes) : 0, earn = (n: number) => usd(perOpenHour(n, p!.contribution_cents, p!.overhead_cents, h)), need = p && deliveriesFor(10000, p.contribution_cents, p.overhead_cents, h);
          const hidden = <><input type="hidden" name="zone" value={z.id} /><input type="hidden" name="name" value={z.name} /></>, others = open.filter((x) => x.id !== z.id);
          return (
            <Card key={z.id} title={z.name} note={p ? `phase ${p.phase}` : undefined} actions={<Badge tone={TONE[z.status]}>{z.status}</Badge>}>
              <div className="space-y-4 text-sm">
                <div><p><b>ZIP</b> {z.zips.join(", ")}</p>{p?.focus && <p className="text-soft">{p.focus}</p>}
                  <p className="mt-1 text-soft">{p ? `${clock(p.opens)} to ${clock(p.closes)}, up to ${Number(p.max_miles)} road miles, at most ${p.max_orders_per_day} orders a day.` : "No limits: every hour, distance and number of orders."}</p></div>
                {p && z.status !== "open" && <div><h3 className="mb-1 font-semibold">Before it opens</h3><ul className="space-y-1">
                  <Check ok={z.prospects >= p.prospects_goal}>{z.prospects} of {p.prospects_goal} merchants in <a className="text-accent underline underline-offset-4" href="/app/crm">Merchant CRM</a></Check>
                  <Check ok={z.anchors >= p.anchors_needed}>{z.anchors} of {p.anchors_needed} anchor merchants committed{z.promised_per_day > 0 && `, about ${z.promised_per_day} orders a day`}</Check>
                  <Check ok={!!z.quote?.valid}>{z.quote ? `${z.quote.provider}: ${usd(z.quote.price_cents)} per delivery, ${z.quote.per_day} a day, ${z.quote.valid ? "valid until" : "ran out on"} ${z.quote.valid_until}` : "No price from a delivery partner yet"}</Check></ul></div>}
                {z.status !== "planned" && <p>{z.orders_today} order{z.orders_today === 1 ? "" : "s"} today{p ? ` of ${p.goal_orders_per_day} aimed for` : ""}{z.waiting > 0 && `, ${z.waiting} waiting for a route`}.{z.quote && z.average_price_cents !== null && ` Average price ${usd(z.average_price_cents)}; ${z.quote.provider} would take ${usd(z.quote.price_cents)} of it.`}</p>}
                {p && <p className="rounded-xl border border-cloud/10 bg-cloud/[0.03] p-3">If each delivery leaves {usd(p.contribution_cents)} and a day costs {usd(p.overhead_cents)}: <b>{earn(p.goal_orders_per_day)}</b> per open hour at {p.goal_orders_per_day} orders, <b>{earn(p.max_orders_per_day)}</b> at {p.max_orders_per_day}.{need && ` $100 needs ${need} a day.`}<span className="mt-1 block text-xs text-quiet">An estimate from your own figures, before your pay and taxes.</span></p>}
                {writer && <div className="space-y-1 border-t border-cloud/10 pt-3">
                  {owner && z.status !== "open" && <details><summary className={more}>Open this zone</summary>
                    <form action={openZone} className="mt-3 grid gap-3">{hidden}<label>Why now<input name="reason" required minLength={5} maxLength={500} /></label>
                      {others.length > 0 && <label className="flex flex-row! items-start gap-2"><input type="checkbox" name="pause_others" value="yes" defaultChecked className="mt-1 w-auto!" /><span>Pause {others.map((x) => x.name).join(", ")} (one zone at a time). Booked orders there are still delivered.</span></label>}<div><Button>Open {z.name}</Button></div></form></details>}
                  {z.status === "open" && <details><summary className={more}>Pause this zone</summary><form action={pauseZone} className="mt-3 grid gap-3">{hidden}<label>Why<input name="reason" required minLength={5} maxLength={500} /></label><div><Button variant="danger">Pause {z.name}</Button></div></form></details>}
                  <details><summary className={more}>Enter a delivery partner&apos;s price</summary>
                    <form action={saveQuote} className="mt-3 grid grid-cols-2 gap-3">{hidden}<label>Partner<input name="provider" required minLength={2} maxLength={80} placeholder="OneRail" /></label><label>Price per delivery ($)<input name="price" type="number" required min={0.01} max={200} step={0.01} /></label>
                      <label>Deliveries a day<input name="per_day" type="number" required min={1} max={5000} /></label><label>Valid until<input name="valid_until" type="date" required /></label><label className="col-span-2">Note<input name="note" maxLength={300} /></label><div className="col-span-2"><Button>Save price</Button></div></form></details>
                  <details><summary className={more}>{p ? "Change this zone" : "Set limits for this zone"}</summary><Form z={z} /></details>
                </div>}
              </div>
            </Card>);
        })}
        {writer && <Card title="Add a zone" fold={zones.some((z) => z.plan)}>
          {!zones.some((z) => z.plan) && <form action={addProposed} className="mb-4"><p className="mb-3 text-sm text-soft">The proposed pilot: Medical Center first, then Brooks / City Base and Stone Oak, then Downtown / Pearl. They are added as plans; you open one when it is ready.</p><Button>Add the four proposed zones</Button></form>}
          <Form /></Card>}
      </div>
    </>
  );
}
