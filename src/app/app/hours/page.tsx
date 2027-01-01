import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, Table } from "../../_ui/ui";
import { timeWords } from "@/lib/time";
import { closeShift, openNeeded, openShift } from "./actions";

type Need = { starts_at: Date; ends_at: Date; booked: number; scheduled: number; usual: string; needed: number; on_shift: string; open_places: number };
/** B123: which hours of a day need couriers, and the places opened for them. */
export default async function Hours({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => {
    const days = await q<{ d: string; l: string }>("select x::date::text d, to_char(x, 'Dy Mon FMDD') l from generate_series((now() at time zone 'America/Chicago')::date, (now() at time zone 'America/Chicago')::date + 6, interval '1 day') x");
    const day = days.find((x) => x.d === sp.day)?.d ?? days[0]!.d;
    return { days, day, need: await q<Need>("select * from public.courier_need($1::date)", [day]),
      shifts: await q<{ id: string; starts_at: Date; ends_at: Date; places: number; status: string; who: string[] }>(
        "select id::text, starts_at, ends_at, places, status, who from public.day_shifts($1::date)", [day]) };
  });
  const gap = (n: Need) => Math.max(0, Math.ceil(n.needed - Number(n.on_shift))), short = d.need.reduce((a, n) => a + Math.max(0, gap(n) - n.open_places), 0);
  return (
    <>
      <PageHeader title="Courier hours" subtitle="See which hours need couriers and open places for them." />
      <Flash sp={sp} />
      <nav aria-label="Day" className="mb-4 flex flex-wrap gap-2">{d.days.map((x) => <a key={x.d} href={`/app/hours?day=${x.d}`} aria-current={x.d === d.day ? "date" : undefined} className={`rounded-lg border px-3 py-1.5 text-sm font-semibold ${x.d === d.day ? "border-signal/50 bg-signal/10 text-signal" : "border-cloud/15 text-cloud/75 hover:bg-cloud/10"}`}>{x.l}</a>)}</nav>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Couriers needed" className="xl:col-span-2" label="estimate">
          <Table label="Couriers needed" head={["Hours", "Booked", "From schedules", "Usual", "Couriers needed", "On shift", "Open places", ""]} empty="This day is over." rows={d.need.map((n) => [timeWords(n.starts_at, n.ends_at).split(", ")[2]!, n.booked, n.scheduled, Number(n.usual), n.needed, Number(n.on_shift), n.open_places,
            gap(n) === 0 ? <Badge key="g" tone="good">covered</Badge> : gap(n) <= n.open_places ? <Badge key="g" tone="warn">{gap(n)} still to fill</Badge> : <Badge key="g" tone="bad">{gap(n)} short</Badge>])} />
          <p className="mt-3 text-xs text-cloud/60">Needed comes from what is booked and scheduled, or the usual number for that weekday if higher, at the planned deliveries per courier hour. “Usual” is the average of the last four weeks.</p>
          {short > 0 && <form action={openNeeded} className="mt-4"><input type="hidden" name="day" value={d.day} /><Button>Open the missing places ({short})</Button></form>}
        </Card>
        <Card title="Open a shift"><form action={openShift} className="grid grid-cols-2 gap-2"><input type="hidden" name="day" value={d.day} />
          <label>From<input name="from" type="time" required defaultValue="12:00" /></label><label>Until<input name="until" type="time" required defaultValue="16:00" /></label><label className="col-span-2">Places to add<input name="places" type="number" required min={1} max={50} defaultValue={1} /></label><div className="col-span-2"><Button>Open shift</Button></div></form>
          <p className="mt-3 text-xs text-cloud/60">Hours that are already open get more places. A shift promises no pay. Couriers are told that, and are paid for the routes they accept.</p></Card>
        <Card title="Shifts" className="xl:col-span-3" label="recorded"><Table label="Shifts" head={["When", "Places", "Taken by", ""]} empty="No shifts are open for this day." rows={d.shifts.map((s) => [timeWords(s.starts_at, s.ends_at), `${s.who.length} of ${s.places}`, s.who.join(", ") || "nobody yet",
          s.status === "open" ? <form key="c" action={closeShift}><input type="hidden" name="day" value={d.day} /><input type="hidden" name="id" value={s.id} /><Button variant="ghost">Close</Button></form> : <Badge key="c">closed</Badge>])} /></Card>
      </div>
    </>
  );
}
