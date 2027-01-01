import map from "@/domains/simulation/break-even-map.json";
import { meetsBoth } from "@/domains/simulation/break-even";
import { Badge, Card, Table, usd } from "../../_ui/ui";

/** B126: where the service can be on time and pay for itself, for the courier pay in force and for the draft (D-047). From scripts/inventory/break-even-map.ts. */
export function BreakEvenMap() {
  const good = map.cells.filter(meetsBoth), signed = (c: number) => `${c < 0 ? "−" : "+"}${usd(Math.abs(c))}`;
  return <Card title="Where it can work" className="xl:col-span-3" label="simulated">
    <p className="text-sm">{good.length} of {map.cells.length} settings are on time (5% late or less) and cover the fixed costs of {usd(map.fixed_per_day_cents)} a day.{" "}
      {good.every((c) => c.policy === "v2") && <>All of them use the courier pay in force; none works with the draft pay that also counts the drive back.</>}</p>
    {(["v2", "v3"] as const).map((policy) => <section key={policy} className="mt-5"><h3 className="text-sm font-semibold">Courier pay {map.policies[policy]}</h3>
      {(["mix", "two", "four"] as const).map((offer) => <details key={offer} open={policy === "v2" && offer === "four"} className="mt-2"><summary className="cursor-pointer text-sm text-cloud/80">{map.offers[offer]}</summary>
        <div className="mt-2"><Table label={`${policy} ${map.offers[offer]}`} head={["Orders a day", ...map.couriers.map((k) => `${k} couriers`)]} rows={map.orders.map((o) => [o, ...map.couriers.map((k) => {
          const c = map.cells.find((x) => x.policy === policy && x.offer === offer && x.orders === o && x.couriers === k)!;
          return <span key={k} className="block min-w-28">{meetsBoth(c) ? <Badge tone="good">works</Badge> : null}<span className="block">{c.late_pct}% late</span><span className="block">{signed(c.after_fixed_per_day_cents)} a day</span><span className="block text-xs text-cloud/60">courier {usd(c.net_available_cents)}/h on shift</span></span>; })])} /></div></details>)}</section>)}
    <p className="mt-3 text-xs text-cloud/60">Two simulated days for each setting, no real orders. “On shift” counts waiting time between routes, so couriers earn far less for each hour they are available than for each hour they drive.</p></Card>;
}
