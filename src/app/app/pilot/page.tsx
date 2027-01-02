import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, Table, when } from "../../_ui/ui";
import { decideDay } from "./actions";

type Status = { day: string; advice: "go" | "no_go"; checks: { name: string; href: string; state: "ok" | "watch" | "stop"; says: string }[]; intake: { active: boolean; reason?: string }; go_live_items_open: number; limits_on: boolean;
  decision: { decision: "go" | "no_go"; note: string; at: string; by: string | null } | null };
const STATE = { ok: ["good", "fine"], watch: ["warn", "watch"], stop: ["bad", "stop"] } as const;

/** B134: one look in the morning: is today a go? The page advises, a person decides, and both are kept. */
export default async function Pilot({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { s, past } = await asUser(async (q) => ({
    s: (await q<{ s: Status }>("select public.pilot_status() s"))[0]!.s,
    past: await q<{ id: string; day: string; decision: string; note: string; by: string | null; at: Date }>(
      "select d.id::text, to_char(d.day, 'Dy Mon FMDD') as day, d.decision, d.note, public.person_name(d.decided_by) \"by\", d.decided_at at from public.pilot_days d order by d.id desc limit 14"),
  }));
  const stops = s.checks.filter((c) => c.state === "stop").length, watch = s.checks.filter((c) => c.state === "watch").length;
  return (
    <>
      <PageHeader title="Is today a go?" subtitle="What you need before you take orders today, and the limits that protect the day." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Checks" className="xl:col-span-2" label="recorded">
          <ul className="divide-y divide-cloud/10 text-sm">{s.checks.map((c) => <li key={c.name} className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0"><a href={c.href} className="font-semibold underline-offset-4 hover:underline">{c.name}</a><p className="text-soft">{c.says}</p></div><Badge tone={STATE[c.state][0]}>{STATE[c.state][1]}</Badge></li>)}</ul>
          <p className="mt-4 text-xs text-quiet">This is about today. {s.go_live_items_open > 0 && <>{s.go_live_items_open} items for going live are still open on the <a className="text-accent underline underline-offset-4" href="/app/readiness">readiness page</a>; a go here does not change them.</>}</p>
        </Card>
        <Card title={s.decision ? (s.decision.decision === "go" ? "Today is a go" : "Today is a no-go") : "Not decided yet"} label="recorded">
          {s.decision && <p className="mb-3 text-sm">{s.decision.note}<span className="block text-xs text-quiet">{s.decision.by ?? "owner"}, {when(s.decision.at)}</span></p>}
          <p className="text-sm">{s.advice === "go" ? (watch ? `Nothing says stop. ${watch} thing(s) to watch.` : "Everything is fine.") : `${stops} check(s) say stop.`}</p>
          {s.intake.active && <p role="status" className="mt-3 rounded-xl border border-amber-300/30 p-3 text-sm text-amber-200">New orders are paused{s.intake.reason ? `: ${s.intake.reason}` : ""}.</p>}
          <form action={decideDay} className="mt-4 grid gap-3"><label>Note<textarea name="note" rows={2} required minLength={5} maxLength={500} placeholder={s.advice === "go" ? "Two couriers confirmed" : "To go anyway, say why"} /></label>
            <div className="flex flex-wrap gap-2"><Button name="decision" value="go" variant={s.advice === "go" ? "primary" : "ghost"}>Go today</Button><Button name="decision" value="no_go" variant={s.advice === "go" ? "ghost" : "danger"}>No-go: pause new orders</Button></div></form>
          <p className="mt-3 text-xs text-quiet">{s.limits_on ? "The limits pause new orders by themselves." : "The limits do not act by themselves yet."} Change that in <a className="text-accent underline underline-offset-4" href="/app/settings">Settings</a>.</p>
        </Card>
        <Card title="Earlier decisions" fold note={past.length} className="xl:col-span-3" label="recorded"><Table label="Earlier decisions" head={["Day", "Decision", "Note", "By", "When"]} empty="No day was decided yet." rows={past.map((d) => [d.day, <Badge key="d" tone={d.decision === "go" ? "good" : "bad"}>{d.decision === "go" ? "go" : "no-go"}</Badge>, d.note, d.by ?? "—", when(d.at)])} /></Card>
      </div>
    </>
  );
}
