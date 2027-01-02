import Link from "next/link";
import { asUser } from "@/server/auth";
import { ADD, progress, TEAM_ROLES, type AddKey, type BoardRow } from "@/domains/onboarding/steps";
import { personaOfRole, type PersonaKey } from "@/lib/personas";
import { Badge, Button, Card, Flash, PageHeader, PersonaBadge } from "../../_ui/ui";
import { addSomeone, courierStatus, newLink, verifyCourier, verifyOrganization, withdraw } from "./actions";

const WHO: Record<AddKey, PersonaKey> = { merchant: "merchant", fleet: "fleet", courier: "courier", dispatcher: "operations", finance: "finance", admin: "hq", merchant_team: "merchant", fleet_team: "fleet" };
const KIND: Record<string, string> = { merchant: "merchant", fleet: "fleet partner", enterprise: "business" };
const OUTCOMES = ["verified", "pending", "rejected"];

function Review({ r, name }: { r: BoardRow; name: string }) {
  return (
    <form action={verifyCourier} className="flex flex-wrap items-end gap-2"><input type="hidden" name="user" value={r.user_id!} />
      {(["document", "insurance"] as const).map((k) => <label key={k}>{k === "document" ? "Documents" : "Insurance"}<select name={k} defaultValue="verified" aria-label={`${k === "document" ? "Documents" : "Insurance"} for ${name}`}>{OUTCOMES.map((x) => <option key={x}>{x}</option>)}</select></label>)}
      <label>First one expires<input name="expires" type="date" required aria-label={`First expiry date for ${name}`} /></label>
      <Button>Record review</Button>
    </form>);
}
function Status({ r, name, only }: { r: BoardRow; name: string; only?: "active" }) {
  const now = r.courier!.status;
  return (
    <form action={courierStatus} className="flex flex-wrap items-end gap-2"><input type="hidden" name="user" value={r.user_id!} />
      {only ? <input type="hidden" name="status" value={only} /> : <label>Change to<select name="status" aria-label={`New status for ${name}`}>{["inactive", "suspended"].filter((x) => x !== now).map((x) => <option key={x}>{x}</option>)}</select></label>}
      <label>Reason<input name="reason" required minLength={3} aria-label={`Reason for ${name}`} defaultValue={only && now === "onboarding" ? "documents and insurance checked" : undefined} /></label>
      <Button variant={only ? "primary" : "ghost"}>{only ? "Activate" : "Change status"}</Button>
    </form>);
}
function Check({ r }: { r: BoardRow }) {
  return (
    <form action={verifyOrganization} className="flex flex-wrap items-end gap-2"><input type="hidden" name="org" value={r.org} />
      <label>Outcome<select name="status" defaultValue="verified" aria-label={`Outcome for ${r.org_name}`}><option value="verified">approve</option><option value="pending">still checking</option><option value="rejected">turn down</option></select></label>
      <label className="min-w-52! flex-1">What you checked<input name="note" required minLength={5} placeholder="state registration, address" aria-label={`What you checked for ${r.org_name}`} /></label>
      <Button>Record check</Button>
    </form>);
}
function LinkForm({ r, name }: { r: BoardRow; name: string }) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <form action={newLink} className="flex min-w-0 flex-wrap items-end gap-2">
        <input type="hidden" name="org" value={r.org} /><input type="hidden" name="role" value={r.role} /><input type="hidden" name="invitation" value={r.invitation ?? ""} />
        <label>Email<input name="email" type="email" required defaultValue={r.email ?? ""} aria-label={`Email for ${name}`} /></label>
        <Button variant="ghost">New link</Button>
      </form>
      {r.invitation && <form action={withdraw}><input type="hidden" name="invitation" value={r.invitation} /><Button variant="ghost" aria-label={`Withdraw the invitation of ${name}`}>Withdraw</Button></form>}
    </div>);
}

function Item({ r, now, today }: { r: BoardRow; now: Date; today: string }) {
  const p = progress(r, now, today), business = r.kind !== "person", name = business ? r.org_name : r.person ?? r.email!;
  const tag = r.kind === "fleet" ? "fleet" as const : business ? "merchant" as const : personaOfRole(r.role);
  const more = "cursor-pointer text-sm text-accent";
  return (
    <li className="grid gap-3 py-5 first:pt-0 last:pb-0 xl:grid-cols-2">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2"><span className="break-words font-semibold">{name}</span>{tag ? <PersonaBadge persona={tag}>{business ? KIND[r.kind] : r.role}</PersonaBadge> : <Badge tone="info">{r.role}</Badge>}
          {r.courier && !["onboarding", "active"].includes(r.courier.status) && <Badge tone="warn">{r.courier.status}</Badge>}{r.verification === "rejected" && <Badge tone="bad">turned down</Badge>}</p>
        <p className="mt-1 break-words text-xs text-quiet">{[business ? r.person ?? r.email : r.org_name, !business && r.person && r.email, r.courier?.screening && `background check ${r.courier.screening}`].filter(Boolean).join(" · ")}</p>
        <ol className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label={`Progress of ${name}`}>
          {p.steps.map((s) => <li key={s.label} className={s.done ? "text-signal" : "text-quiet"}><span aria-hidden="true">{s.done ? "●" : "○"}</span> {s.label}<span className="sr-only">{s.done ? ", done" : ", not yet"}</span></li>)}
        </ol>
      </div>
      <div className="grid min-w-0 content-start gap-3">
        <p className="text-sm">{p.next}</p>
        {p.action === "link" && !(r.kind === "person" && r.role === "owner") && <LinkForm r={r} name={name} />}
        {p.action === "check" && <Check r={r} />}
        {p.action === "review" && <Review r={r} name={name} />}
        {p.action === "activate" && <Status r={r} name={name} only="active" />}
        {business && p.action === "link" && r.verification !== "verified" && <details><summary className={more}>Check the business now</summary><div className="mt-2"><Check r={r} /></div></details>}
        {r.courier && <details><summary className={more}>More for {name}</summary><div className="mt-2 grid gap-3">{p.action === "activate" && <Review r={r} name={name} />}<Status r={r} name={name} /></div></details>}
      </div>
    </li>);
}

export default async function Onboard({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, key: AddKey = typeof sp.add === "string" && Object.hasOwn(ADD, sp.add) ? sp.add as AddKey : "merchant", a = ADD[key];
  const { board, orgs, waiting } = await asUser(async (q) => ({
    board: (await q<{ b: BoardRow[] }>("select public.onboarding_board() b"))[0]!.b,
    orgs: await q<{ id: string; name: string; kind: string }>("select id::text, name, kind from public.organizations where kind in ('platform','merchant','fleet') and status = 'active' and verification_status <> 'rejected' order by lower(name)"),
    waiting: (await q<{ n: number }>("select count(*)::int n from public.merchant_applications where status = 'waiting'"))[0]!.n,
  }));
  const now = new Date(), today = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const open = board.filter((r) => r.verification !== "rejected"), closed = board.filter((r) => r.verification === "rejected");
  const yours = open.filter((r) => ["check", "review", "activate"].includes(progress(r, now, today).action)).length;
  const at = orgs.filter((o) => o.kind === a.org), team = key === "merchant_team" || key === "fleet_team" ? TEAM_ROLES[key] : null;
  return (
    <>
      <PageHeader title="Onboarding" subtitle="Add a merchant, a courier or a teammate, and follow each one until they are ready." />
      <Flash sp={sp} />
      {waiting > 0 && <p className="mb-4 rounded-xl bg-accent/10 px-4 py-3 text-sm ring-1 ring-accent/30">{waiting === 1 ? "One shop has" : `${waiting} shops have`} applied on the website. <Link className="font-semibold text-accent underline-offset-4 hover:underline" href="/app/crm">Read and decide</Link></p>}
      <div className="grid gap-4">
        <Card title="Add someone">
          <nav aria-label="Who are you adding?" className="flex flex-wrap gap-2">
            {(Object.keys(ADD) as AddKey[]).map((k) => <Link key={k} href={`/app/onboard?add=${k}`} scroll={false} aria-current={k === key ? "true" : undefined}
              className={`inline-flex min-h-11 items-center rounded-lg px-4 text-sm font-semibold transition ${k === key ? "bg-accent text-carbon" : "border border-cloud/20 hover:bg-cloud/10"}`}><span data-persona={WHO[k]} className={`mr-2 h-2 w-2 rounded-full ${k === key ? "bg-carbon" : "bg-accent"}`} aria-hidden="true" />{ADD[k].label}</Link>)}
          </nav>
          <p className="mt-4 text-sm text-soft">{a.what}</p>
          {team && at.length === 0 ? <p className="mt-3 text-sm">Add {key === "fleet_team" ? "a fleet partner" : "a merchant"} first.</p> : (
            <form key={key} action={addSomeone} className="mt-3 flex flex-wrap items-end gap-3">
              <input type="hidden" name="add" value={key} />
              {a.org === "new" && <label className="min-w-52! flex-1">Business name<input name="name" required minLength={2} maxLength={120} /></label>}
              {a.org === "hq" && <input type="hidden" name="org" value={orgs.find((o) => o.kind === "platform")?.id ?? ""} />}
              {team && <><label>{key === "fleet_team" ? "Fleet" : "Shop"}<select name="org" required>{at.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
                <label>What they do<select name="role">{team.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label></>}
              <label className="min-w-52! flex-1">{a.org === "new" ? "Owner's email" : "Their email"}<input name="email" type="email" required autoComplete="off" /></label>
              <Button>Create link</Button>
            </form>)}
          <p className="mt-3 text-xs text-quiet">You get a one-time link to send yourself. It works for seven days and only for that email address. People who receive or send a single parcel need no invitation.</p>
        </Card>
        <Card title={`In progress · ${open.length}`} label="recorded">
          {open.length === 0 ? <p className="text-sm text-quiet">Nobody is waiting. People leave this list when they are ready to work.</p> : <>
            <p className="mb-4 text-sm text-soft">{yours === 0 ? "Nothing waits on you right now." : yours === 1 ? "One needs something from you." : `${yours} need something from you.`}</p>
            <ul className="divide-y divide-cloud/10">{open.map((r) => <Item key={`${r.invitation ?? r.user_id ?? ""}${r.org}${r.role}`} r={r} now={now} today={today} />)}</ul></>}
          {closed.length > 0 && <details className="mt-5"><summary className="cursor-pointer text-sm text-accent">Turned down · {closed.length}</summary>
            <ul className="mt-3 divide-y divide-cloud/10">{closed.map((r) => <li key={r.org} className="grid gap-2 py-4"><p className="font-semibold">{r.org_name}</p><Check r={r} /></li>)}</ul></details>}
          <p className="mt-4 text-xs text-quiet">Checks here are your own word that you looked; no outside service confirms them. A courier is activated only with documents and insurance that are approved and have not expired.</p>
        </Card>
      </div>
    </>
  );
}
