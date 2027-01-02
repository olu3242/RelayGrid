import { endCourierHours, endWork, startWork } from "../app/work-actions";
import type { MyWork, WorkKind } from "@/server/services/work";
import { Badge, Button, Card, Table } from "./ui";

const clock = (d: Date | string) => new Date(d).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });
const SAYS = {
  courier: { title: "Your working hours", on: "You get route offers until then. You can decline any of them.", off: "You get no new route offers while you are off.", note: "Being on is not a promise of work or pay: you are paid for the routes you accept." },
  dispatch: { title: "Dispatch hours", on: "Your team sees that you are on dispatch.", off: "Start when you take over dispatch, so the team knows who to ask.", note: "This shows who is on duty. It does not change what you may do." },
} as const;

/** One button to start working, one to end. */
export function WorkCard({ kind, open, planned, routes, weekHours, endedFor, suggest, back, blocked = [], className = "" }: MyWork & { kind: WorkKind; back: string; blocked?: string[]; className?: string }) {
  const t = SAYS[kind], hidden = <><input type="hidden" name="kind" value={kind} /><input type="hidden" name="back" value={back} /></>, on = open && !planned;
  return (
    <Card title={t.title} className={className} label="recorded">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div role="status" aria-label={t.title} className="min-w-0">
          <p className="flex items-center gap-2.5 font-display text-2xl font-semibold"><span aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 rounded-full ${on ? "bg-signal" : open ? "bg-warn" : "bg-cloud/30"}`} />{on ? "You are working" : open ? "Your planned hours have begun" : "You are off"}</p>
          <p className="mt-1 text-sm text-soft">{open ? <>{open.since ? `Since ${clock(open.since)}, until ${clock(open.until)}. ` : `Until ${clock(open.until)}. `}{planned ? "You already get offers. Press start to show dispatch that you are here." : t.on}</> : t.off}</p>
          {endedFor && <p className="mt-1 text-sm text-warn">Operations ended your hours: {endedFor}</p>}
          {routes > 0 && <p className="mt-1 text-sm text-warn">{open ? "You have" : "You still have"} {routes} route{routes > 1 ? "s" : ""} to finish.</p>}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {!(blocked.length && !open) && <form action={startWork} className="flex items-end gap-2">{hidden}<label>{on ? "Change end to" : "Work until"}<input key={suggest} type="time" name="until" required defaultValue={suggest} /></label><Button variant={on ? "ghost" : "primary"} className="min-h-12 px-5!">{on ? "Save" : "Start working"}</Button></form>}
          {open && <form action={endWork}>{hidden}<Button variant="danger" className="min-h-12 px-5!">End working hours</Button></form>}
        </div>
      </div>
      {blocked.length > 0 && !open && <p className="mt-3 text-sm text-warn">You can start once this is settled: {blocked.join("; ")}.</p>}
      <p className="mt-3 text-xs text-quiet">{weekHours > 0 && `${weekHours} hours in the last 7 days. `}{t.note}</p>
    </Card>
  );
}

export interface WorkBoard {
  dispatch: { name: string; since: string; until: string }[];
  couriers: { id: string; name: string; since: string | null; until: string | null; routes: number; state: "working" | "planned" | "finishing" }[];
  ended: { name: string; kind: WorkKind; since: string; at: string; note: string | null }[];
}
const STATE = { working: ["good", "working"], planned: ["warn", "planned, has not started"], finishing: ["info", "off, finishing a route"] } as const;

export function WhoIsWorking({ board: b, className = "" }: { board: WorkBoard; className?: string }) {
  const working = b.couriers.filter((c) => c.state === "working").length;
  return (
    <Card title="Who is working" className={className} label="recorded" note={`${working} courier${working === 1 ? "" : "s"}`}>
      <p className="mb-3 text-sm">{b.dispatch.length ? <>On dispatch: {b.dispatch.map((d) => `${d.name} until ${clock(d.until)}`).join(", ")}.</> : <span className={working ? "text-warn" : "text-soft"}>Nobody is on dispatch{working ? " while couriers are working" : ""}.</span>}</p>
      <Table label="Who is working" head={["Courier", "Now", "Since", "Until", "Routes", ""]} empty="No courier is working." rows={b.couriers.map((c) => [c.name, <Badge key="s" tone={STATE[c.state][0]}>{STATE[c.state][1]}</Badge>, c.since ? clock(c.since) : "", c.until ? clock(c.until) : "", c.routes,
        c.state === "finishing" ? "" : <form key="e" action={endCourierHours} className="flex min-w-60 gap-1"><input type="hidden" name="user" value={c.id} /><input name="reason" required minLength={5} maxLength={200} placeholder="why" aria-label={`Why end the hours of ${c.name}`} /><Button variant="ghost" aria-label={`End the hours of ${c.name}`}>End</Button></form>])} />
      {b.ended.length > 0 && <details className="mt-3 text-sm"><summary className="cursor-pointer py-1 font-semibold text-accent">Ended in the last day ({b.ended.length})</summary>
        <ul className="mt-2 space-y-1 text-soft">{b.ended.map((e, i) => <li key={i}>{e.name}{e.kind === "dispatch" ? " (dispatch)" : ""}: {clock(e.since)} to {clock(e.at)}{e.note ? `, ${e.note}` : ""}</li>)}</ul></details>}
    </Card>
  );
}
