import { asUser } from "@/server/auth";
import { SWITCHES, switchMissing, type SwitchKey } from "@/server/connection-settings";
import { Badge, Button, Card, StatusBadge, Table, when } from "../../_ui/ui";
import { alertContact, dispatchLimits, promiseRate, testMessage, toggle } from "./actions";

export type Controls = { on: Record<SwitchKey, boolean>; limits: { from: string; until: string; max_offers_per_hour: number; max_open_offers: number; max_pay_cents: number };
  dispatch_block: string | null; automatic_offers_last_hour: number; alert_contact: { email?: string; phone?: string }; promise: { per_hour: number; risk_minutes: number } };

/** B106-B115: everything that acts on its own or talks to another company, each with its own switch. All are off to begin with. */
export async function Switches() {
  const { c, log } = await asUser(async (q) => ({
    c: (await q<{ c: Controls }>("select public.control_status() c"))[0]!.c,
    log: await q<{ id: string; kind: string; channel: string; template: string; status: string; error: string | null; at: Date }>(
      "select id::text, kind, channel, template, status, error, coalesce(sent_at, created_at) at from public.outbound_messages order by created_at desc limit 10"),
  }));
  return (
    <>
      <Card title="Automatic work and connections" className="xl:col-span-3" label="recorded">
        <ul className="divide-y divide-cloud/10">{(Object.keys(SWITCHES) as SwitchKey[]).map((k) => {
          const on = c.on[k], missing = switchMissing(k), { name, says } = SWITCHES[k];
          return <li key={k} className="grid gap-3 py-4 first:pt-0 last:pb-0 lg:grid-cols-2 lg:items-end">
            <div className="min-w-0"><p className="font-semibold">{name} <Badge tone={on ? "good" : "muted"}>{on ? "on" : "off"}</Badge></p><p className="mt-1 text-sm text-cloud/70">{says}</p>
              {missing.length > 0 && <p className="mt-1 text-xs break-words text-amber-200/90">Not connected yet. Missing: {missing.join(", ")}.</p>}</div>
            {(on || missing.length === 0) && <form action={toggle} className="flex flex-wrap items-end gap-2"><input type="hidden" name="key" value={k} /><input type="hidden" name="on" value={on ? "no" : "yes"} />
              <label className="min-w-48! flex-1">Why<input name="reason" required minLength={5} aria-label={`Reason for ${name}`} /></label><Button variant={on ? "danger" : "ghost"} aria-label={`Turn ${on ? "off" : "on"} ${name}`}>Turn {on ? "off" : "on"}</Button></form>}
          </li>; })}</ul>
      </Card>
      <Card title="Limits for automatic dispatch" className="xl:col-span-2" label="recorded"><form action={dispatchLimits} className="grid gap-2 sm:grid-cols-2">
        <label>From<input name="from" type="time" required defaultValue={c.limits.from} /></label><label>Until<input name="until" type="time" required defaultValue={c.limits.until} /></label>
        <label>Offers an hour, at most<input name="per_hour" type="number" min={1} max={200} required defaultValue={c.limits.max_offers_per_hour} /></label><label>Open offers at once, at most<input name="open" type="number" min={1} max={100} required defaultValue={c.limits.max_open_offers} /></label>
        <label>Pay for one route, at most ($)<input name="pay" type="number" min={5} max={500} step="0.01" required defaultValue={c.limits.max_pay_cents / 100} /></label><label>Why<input name="reason" required minLength={5} aria-label="Reason for the limits" /></label>
        <div><Button variant="ghost">Save limits</Button></div></form>
        <p className="mt-3 text-xs text-cloud/60">A route that needs more pay than this waits for a person. It also stops by itself while a critical alert is open.</p></Card>
      <Card title="Deliveries one courier can make" label="recorded"><form action={promiseRate} className="grid gap-2">
        <label>Per hour on shift<input name="per_hour" type="number" required min={0.5} max={4} step="0.1" defaultValue={c.promise.per_hour} /></label><label>Why<input name="reason" required minLength={5} aria-label="Reason for the hourly number" /></label><div><Button variant="ghost">Save number</Button></div></form>
        <p className="mt-3 text-xs text-cloud/60">Used for delivery times and courier hours. Higher means more orders accepted and more of them late. Set it from your own weekly report.</p></Card>
      <Card title="On-call contact" label="recorded"><form action={alertContact} className="grid gap-2">
        <label>Email<input name="email" type="email" defaultValue={c.alert_contact.email ?? ""} /></label><label>Mobile number<input name="phone" type="tel" defaultValue={c.alert_contact.phone ?? ""} /></label><div><Button variant="ghost">Save contact</Button></div></form>
        {c.on.alert_messages && <form action={testMessage} className="mt-3"><Button variant="ghost">Send a test message</Button></form>}</Card>
      {log.length > 0 && <Card title="Latest messages" className="xl:col-span-3" label="recorded"><Table label="Latest messages" head={["Message", "By", "Status", "When"]} rows={log.map((m) => [
        m.kind === "recipient_update" ? `Delivery ${m.template.replaceAll("_", " ")}` : m.template.replaceAll("_", " "), m.channel === "sms" ? "text" : m.channel,
        <span key="s"><StatusBadge s={m.status} />{m.error && <div className="mt-1 max-w-xs text-xs text-amber-200/90">{m.error}</div>}</span>, when(m.at)])} />
        <p className="mt-2 text-xs text-cloud/60">Addresses and texts are not kept here.</p></Card>}
    </>
  );
}
