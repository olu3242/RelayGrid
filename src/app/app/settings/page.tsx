import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { UUID } from "@/domains/orders/search";
import { holdsEverySingle, policyChanges, policySamples } from "@/domains/economics/policy-diff";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, when } from "../../_ui/ui";
import { TeamMembers } from "../team-members";
import { Switches } from "./switches";
import { accountStatus, activatePolicy, aiBudget, findAccount, merchantAccess, rateLimit, targets } from "./actions";

type Policy = { id: string; kind: string; version: string; status: string; params: Record<string, never>; notes: string | null; activated_at: Date | null };
type Account = { user_id: string; email: string; display_name: string | null; status: string; reason: string | null; memberships: { organization: string; role: string; status: string }[] };
const KIND: Record<string, string> = { merchant_pricing: "Delivery prices", courier_compensation: "Courier pay", return_billing: "Return charges" };

export default async function Settings({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, wanted = typeof sp.account === "string" && UUID.test(sp.account) ? sp.account : null;
  const d = await asUser(async (q, s) => {
    const hq = (await myWorkspaces(q)).find((w) => w.persona === "hq");
    if (!hq) return null;                                     // the layout guard explains; nothing below is loaded for anyone else
    const owner = hq.role === "owner";
    return { hq, owner, me: s.sub,
      policies: await q<Policy>("select id::text, kind, version, status, params, notes, activated_at from public.pricing_policies where kind in ('merchant_pricing','courier_compensation','return_billing') and status in ('active','draft') order by kind, status"),
      merchants: await q<{ id: string; name: string }>("select id::text, name from public.organizations where kind = 'merchant' order by name limit 500"),
      grants: await q<{ id: string; org: string | null; reason: string; expires_at: Date; who: string }>(`select g.id::text, o.name org, g.reason, g.expires_at, case when g.granted_to = $1 then 'you' else 'a colleague' end who
          from public.hq_access_grants g left join public.organizations o on o.id = g.organization_id where g.revoked_at is null and g.expires_at > now() order by g.expires_at`, [s.sub]),
      limits: await q<{ scope: string; max_hits: number; window_seconds: number; description: string | null }>("select to_jsonb(r)->>'scope' scope, (to_jsonb(r)->>'max_hits')::int max_hits, (to_jsonb(r)->>'window_seconds')::int window_seconds, to_jsonb(r)->>'note' description from public.rate_limit_policies() r"),
      target: owner ? (await q<{ income: number; reserve: number }>("select monthly_income_target_cents income, min_cash_reserve_cents reserve from public.founder_targets"))[0] : null,
      budget: (await q<{ budget_cents: number; spent_cents: number }>("select budget_cents, spent_cents from public.inference_budgets where period = date_trunc('month', now())::date"))[0] ?? null };
  });
  if (!d) return null;
  // Its own call: it refuses without a privileged session while the rest of the page still works.
  const account = wanted ? await asUser((q) => q<{ a: Account | null }>("select public.account_overview($1) a", [wanted])).then((r) => r[0]!.a, () => null) : null;
  const inForce = (kind: string) => d.policies.find((p) => p.kind === kind && p.status === "active")!;
  const samples = (draft?: Policy) => policySamples(draft?.kind === "merchant_pricing" ? draft : inForce("merchant_pricing"), draft?.kind === "courier_compensation" ? draft : inForce("courier_compensation"));
  const current = samples();
  return (
    <>
      <PageHeader title="Settings" subtitle="Who has access, and the numbers the business runs on. Every change here is recorded in the audit trail." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <TeamMembers team="hq" org={d.hq.organization_id!} className="xl:col-span-3" />
        <Card title="Find an account" className="xl:col-span-2" label="recorded">
          <form action={findAccount} className="flex flex-wrap items-end gap-2"><label className="min-w-60! flex-1">Email address<input name="email" type="email" required autoComplete="off" /></label><Button variant="ghost">Find</Button></form>
          {account && <div id="account" className="mt-4 space-y-3 border-t border-cloud/10 pt-4 text-sm">
            <p className="break-words"><span className="font-semibold">{account.display_name ?? "No name yet"}</span> · {account.email} <StatusBadge s={account.status} /></p>
            {account.reason && <p className="text-soft">Suspended: {account.reason}</p>}
            <p className="text-soft">{account.memberships.map((m) => `${m.organization} (${m.role}${m.status === "active" ? "" : `, ${m.status}`})`).join(", ") || "Not a member of any organization."}</p>
            {account.status === "erased" ? <p>This account was erased and cannot be reopened.</p> : account.user_id === d.me ? <p>This is your own account.</p> : <form action={accountStatus} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="user" value={account.user_id} /><label className="min-w-60! flex-1">Reason<input name="reason" required minLength={5} /></label>
              <Button name="status" value={account.status === "active" ? "suspended" : "active"} variant={account.status === "active" ? "danger" : "primary"}>{account.status === "active" ? "Suspend account" : "Restore account"}</Button></form>}
          </div>}
          <p className="mt-3 text-xs text-quiet">Suspending blocks the person in every organization. To block them in one team only, use that team&apos;s list.</p>
        </Card>
        <Card title="Merchant support access" fold label="recorded">
          <p className="mb-3 text-sm text-soft">Opens one merchant&apos;s drafts, team and audit trail to you for a short time.</p>
          <form action={merchantAccess} className="grid gap-2"><input type="hidden" name="op" value="open" />
            <label>Merchant<select name="org" required>{d.merchants.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            <label>For<select name="minutes" defaultValue="60"><option value="30">30 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select></label>
            <label>Why<input name="reason" required minLength={10} /></label><div><Button variant="ghost">Open access</Button></div></form>
          <ul className="mt-4 space-y-3 text-sm">{d.grants.map((g) => <li key={g.id} className="flex flex-wrap items-center justify-between gap-2"><span>{g.org} · {g.who} until {when(g.expires_at)}<span className="block text-xs text-quiet">{g.reason}</span></span>
            <form action={merchantAccess}><input type="hidden" name="op" value="end" /><input type="hidden" name="id" value={g.id} /><Button variant="ghost">End now</Button></form></li>)}</ul>
        </Card>
        <Switches />
        <Card title="Prices and courier pay" className="xl:col-span-3" label="recorded">
          <div className="grid gap-6 lg:grid-cols-3">{Object.entries(KIND).map(([kind, name]) => {
            const active = d.policies.find((p) => p.kind === kind && p.status === "active"), drafts = d.policies.filter((p) => p.kind === kind && p.status === "draft");
            return <div key={kind} className="min-w-0 text-sm"><h3 className="font-semibold">{name}</h3><p className="text-soft">In force: {active?.version ?? "none"}</p>
              {drafts.length === 0 && <p className="mt-1 text-xs text-quiet">No draft waiting.</p>}
              {drafts.map((p) => { const then = kind === "return_billing" ? null : samples(p), stops = !!then && holdsEverySingle(then); return <div key={p.id} className="mt-3 border-t border-cloud/10 pt-3"><p>Draft: <span className="font-mono">{p.version}</span></p>{p.notes && <p className="mt-1 text-xs text-quiet">{p.notes}</p>}
                {then && <div className="my-3"><Table label={`Typical deliveries under ${p.version}`} head={["Delivery", "Left for Ziplogistics now", "Then"]} rows={then.map((x, i) => [`${x.miles} mi${x.batch > 1 ? `, ${x.batch} on one route` : ""}`, usd(current[i]!.left), <span key="t">{usd(x.left)}{x.held ? " · held" : ""}</span>])} />
                  {stops && <p role="note" className="mt-2 rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-amber-200/90">Every single delivery would be held: today&apos;s price does not cover this pay. Only orders that share a route could be sold.</p>}</div>}
                <details className="my-2"><summary className="cursor-pointer font-semibold text-accent">What would change</summary><Table label={`Changes in ${p.version}`} head={["Setting", "Now", "Then"]} empty="Nothing." rows={policyChanges(active?.params ?? {}, p.params).map((c) => [<span key="k" className="break-all">{c.key.replaceAll("_", " ")}</span>, c.from, c.to])} /></details>
                <form action={activatePolicy} className="grid gap-2"><input type="hidden" name="id" value={p.id} /><label>Type the version to switch<input name="confirm" required autoComplete="off" placeholder={p.version} /></label>{stops && <label className="flex-row! items-center gap-2"><input type="checkbox" name="understood" required className="w-auto!" /> I want this even though single deliveries would be held</label>}<div><Button variant="ghost">Put in force</Button></div></form></div>; })}</div>; })}</div>
          <p className="mt-4 text-xs text-quiet">A switch applies to new quotes and offers at once. Agreed prices and accepted offers keep the version they were made with. The previous version is retired and cannot be put back from here.</p>
        </Card>
        {d.owner && <Card title="Targets" fold label="assumption"><form action={targets} className="grid gap-2">
          <label>Monthly income target ($)<input name="income" type="number" min={0} step="0.01" required defaultValue={(d.target?.income ?? 0) / 100} /></label><label>Cash to keep in reserve ($)<input name="reserve" type="number" min={0} step="0.01" required defaultValue={(d.target?.reserve ?? 0) / 100} /></label><div><Button variant="ghost">Save targets</Button></div></form></Card>}
        {d.owner && <Card title="AI budget this month" fold label="recorded"><p className="mb-3 text-sm text-soft">{d.budget ? `${usd(d.budget.spent_cents)} used of ${usd(d.budget.budget_cents)}.` : "No budget set, so paid AI calls are refused."}</p>
          <form action={aiBudget} className="grid gap-2"><label>Limit ($, up to 1,000)<input name="budget" type="number" min={0} max={1000} step="0.01" required defaultValue={(d.budget?.budget_cents ?? 0) / 100} /></label><div><Button variant="ghost">Save budget</Button></div></form></Card>}
        <Card title="Request limits" fold note={`${d.limits.length} limits`} className="xl:col-span-3" label="recorded"><details><summary className="cursor-pointer text-sm font-semibold text-accent">Show {d.limits.length} limits</summary>
          <Table label="Request limits" head={["Limit", "Allows", "Change"]} rows={d.limits.map((l) => [<span key="n">{l.scope.replaceAll("_", " ")}<span className="block text-xs text-quiet">{l.description}</span></span>, `${l.max_hits} every ${l.window_seconds} s`,
            <form key="f" action={rateLimit} className="flex min-w-96 items-center gap-2"><input type="hidden" name="scope" value={l.scope} /><input name="max" type="number" min={1} required defaultValue={l.max_hits} aria-label={`Requests for ${l.scope}`} className="w-24" />
              <input name="seconds" type="number" min={1} required defaultValue={l.window_seconds} aria-label={`Seconds for ${l.scope}`} className="w-24" /><input name="reason" required minLength={10} placeholder="reason" aria-label={`Reason for ${l.scope}`} /><Button variant="ghost">Save</Button></form>])} /></details></Card>
      </div>
    </>
  );
}
