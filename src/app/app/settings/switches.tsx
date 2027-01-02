import { asUser } from "@/server/auth";
import { SWITCHES, switchMissing, type SwitchKey } from "@/server/connection-settings";
import { Badge, Button, Card, StatusBadge, Table, when } from "../../_ui/ui";
import { Fold } from "../../_ui/fold";
import { alertContact, dispatchLimits, intakeLimits, promiseRate, timePrices, testMessage, toggle } from "./actions";

export type Controls = { on: Record<SwitchKey, boolean>; limits: { from: string; until: string; max_offers_per_hour: number; max_open_offers: number; max_pay_cents: number };
  dispatch_block: string | null; automatic_offers_last_hour: number; alert_contact: { email?: string; phone?: string }; promise: { per_hour: number; risk_minutes: number };
  time_prices: { wide_minutes: number; tight_minutes: number; wide_off_bps: number; tight_add_bps: number; busy_add_bps: number; busy_from_pct: number }; intake_limits: { max_orders_per_day: number; max_waiting: number; max_late: number } };

/** B106-B115: everything that acts on its own or talks to another company, each with its own switch. All are off to begin with. */
export async function Switches() {
  const { c, log } = await asUser(async (q) => ({
    c: (await q<{ c: Controls }>("select public.control_status() c"))[0]!.c,
    log: await q<{ id: string; kind: string; channel: string; template: string; status: string; error: string | null; at: Date }>(
      "select id::text, kind, channel, template, status, error, coalesce(sent_at, created_at) at from public.outbound_messages order by created_at desc limit 10"),
  }));
  const keys = Object.keys(SWITCHES) as SwitchKey[], ready = (k: SwitchKey) => switchMissing(k).length === 0;
  const groups = [{ name: "On now", keys: keys.filter((k) => c.on[k]), closed: false }, { name: "Ready to turn on", keys: keys.filter((k) => !c.on[k] && ready(k)), closed: true },
    { name: "Waiting for a connection", keys: keys.filter((k) => !c.on[k] && !ready(k)), closed: true }];
  const row = (k: SwitchKey) => {
      const on = c.on[k], missing = switchMissing(k), { name, says } = SWITCHES[k];
      return <li key={k} className="grid gap-3 py-4 first:pt-0 last:pb-0 lg:grid-cols-2 lg:items-end">
        <div className="min-w-0"><p className="font-semibold">{name} <Badge tone={on ? "good" : "muted"}>{on ? "on" : "off"}</Badge></p><p className="mt-1 text-sm text-soft">{says}</p>
          {missing.length > 0 && <p className="mt-1 text-xs break-words text-amber-200/90">Not connected yet. Missing: {missing.join(", ")}.</p>}</div>
        {(on || missing.length === 0) && <form action={toggle} className="flex flex-wrap items-end gap-2"><input type="hidden" name="key" value={k} /><input type="hidden" name="on" value={on ? "no" : "yes"} />
          <label className="min-w-48! flex-1">Why<input name="reason" required minLength={5} aria-label={`Reason for ${name}`} /></label><Button variant={on ? "danger" : "ghost"} aria-label={`Turn ${on ? "off" : "on"} ${name}`}>Turn {on ? "off" : "on"}</Button></form>}

      </li>;
  };
  return (
    <>
      <Card title="Automatic work and connections" className="xl:col-span-3" label="recorded">
        <div className="divide-y divide-cloud/10">{groups.filter((g) => g.keys.length > 0).map((g) => <Fold key={g.name} name={g.name} closed={g.closed} className="py-1" summary={<span className="flex min-h-11 w-full items-center gap-3 font-semibold">{g.name}<span className="ml-auto text-xs font-normal text-quiet">{g.keys.length}</span></span>}>
          <ul className="divide-y divide-cloud/10 pb-3">{g.keys.map(row)}</ul></Fold>)}</div>
      </Card>
      <Card title="Limits for automatic dispatch" fold className="xl:col-span-2" label="recorded"><form action={dispatchLimits} className="grid gap-2 sm:grid-cols-2">
        <label>From<input name="from" type="time" required defaultValue={c.limits.from} /></label><label>Until<input name="until" type="time" required defaultValue={c.limits.until} /></label>
        <label>Offers an hour, at most<input name="per_hour" type="number" min={1} max={200} required defaultValue={c.limits.max_offers_per_hour} /></label><label>Open offers at once, at most<input name="open" type="number" min={1} max={100} required defaultValue={c.limits.max_open_offers} /></label>
        <label>Pay for one route, at most ($)<input name="pay" type="number" min={5} max={500} step="0.01" required defaultValue={c.limits.max_pay_cents / 100} /></label><label>Why<input name="reason" required minLength={5} aria-label="Reason for the limits" /></label>
        <div><Button variant="ghost">Save limits</Button></div></form>
        <p className="mt-3 text-xs text-quiet">A route that needs more pay than this waits for a person. It also stops by itself while a critical alert is open.</p></Card>
      <Card title="Deliveries one courier can make" fold label="recorded"><form action={promiseRate} className="grid gap-2">
        <label>Per hour on shift<input name="per_hour" type="number" required min={0.5} max={4} step="0.1" defaultValue={c.promise.per_hour} /></label><label>Why<input name="reason" required minLength={5} aria-label="Reason for the hourly number" /></label><div><Button variant="ghost">Save number</Button></div></form>
        <p className="mt-3 text-xs text-quiet">Used for delivery times and courier hours. Higher means more orders accepted and more of them late. Set it from your own weekly report.</p></Card>
      <Card title="Prices by delivery time" fold label="recorded"><form action={timePrices} className="grid grid-cols-2 gap-2">
        <label>Wide time, less (%)<input name="wide" type="number" required min={0} max={30} step="0.5" defaultValue={c.time_prices.wide_off_bps / 100} /></label><label>Tight time, more (%)<input name="tight" type="number" required min={0} max={30} step="0.5" defaultValue={c.time_prices.tight_add_bps / 100} /></label>
        <label>Nearly full time, more (%)<input name="busy" type="number" required min={0} max={30} step="0.5" defaultValue={c.time_prices.busy_add_bps / 100} /></label><label>Nearly full from (%)<input name="from" type="number" required min={30} max={100} defaultValue={c.time_prices.busy_from_pct} /></label>
        <label className="col-span-2">Why<input name="reason" required minLength={5} aria-label="Reason for the time prices" /></label><div><Button variant="ghost">Save prices</Button></div></form>
        <p className="mt-3 text-xs text-quiet">Wide is {c.time_prices.wide_minutes / 60} hours or more, tight is {c.time_prices.tight_minutes} minutes or less. The discount is never larger than an order on its own can afford, so short trips get less of it.</p></Card>
      <Card title="Limits that pause new orders" fold label="recorded"><form action={intakeLimits} className="grid gap-2">
        <label>Orders a day, at most<input name="orders" type="number" required min={1} max={1000} defaultValue={c.intake_limits.max_orders_per_day} /></label><label>Waiting for a courier, at most<input name="waiting" type="number" required min={1} max={200} defaultValue={c.intake_limits.max_waiting} /></label>
        <label>Past their time, at most<input name="late" type="number" required min={0} max={100} defaultValue={c.intake_limits.max_late} /></label><label>Why<input name="reason" required minLength={5} aria-label="Reason for the order limits" /></label><div><Button variant="ghost">Save order limits</Button></div></form>
        <p className="mt-3 text-xs text-quiet">An open critical alert pauses new orders too. They open again after at least 15 minutes, once everything is under the limits.</p></Card>
      <Card title="On-call contact" fold={!!(c.alert_contact.email || c.alert_contact.phone)} note={c.alert_contact.email || c.alert_contact.phone ? "set" : "nobody yet"} label="recorded"><form action={alertContact} className="grid gap-2">
        <label>Email<input name="email" type="email" defaultValue={c.alert_contact.email ?? ""} /></label><label>Mobile number<input name="phone" type="tel" defaultValue={c.alert_contact.phone ?? ""} /></label><div><Button variant="ghost">Save contact</Button></div></form>
        {c.on.alert_messages && <form action={testMessage} className="mt-3"><Button variant="ghost">Send a test message</Button></form>}</Card>
      {log.length > 0 && <Card title="Latest messages" fold className="xl:col-span-3" label="recorded"><Table label="Latest messages" head={["Message", "By", "Status", "When"]} rows={log.map((m) => [
        m.kind === "recipient_update" ? `Delivery ${m.template.replaceAll("_", " ")}` : m.template.replaceAll("_", " "), m.channel === "sms" ? "text" : m.channel,
        <span key="s"><StatusBadge s={m.status} />{m.error && <div className="mt-1 max-w-xs text-xs text-amber-200/90">{m.error}</div>}</span>, when(m.at)])} />
        <p className="mt-2 text-xs text-quiet">Addresses and texts are not kept here.</p></Card>}
    </>
  );
}
