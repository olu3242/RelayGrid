import Link from "next/link";
import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { TeamInvites } from "../team-invites";
import { optional } from "@/server/db";
import { Badge, Button, Card, Flash, PageHeader, Stat, Table, StatusBadge, usd, short, when, DataLabel } from "../../_ui/ui";
import { dailyBriefing, weeklyReview, type CommandCenterExtended } from "@/domains/economics/briefing";
import { acknowledgeIntervention, assignIntervention, continuityControl, courierStatus, createPartner, resolveIntervention, verifyCourier, verifyOrganization } from "./actions";

type Iv = { id: string; source: string; severity: string; summary: string; business_impact: string; entity_kind: string; entity_id: string;
  owner_role: string; recommended_response: string; recovery_action: string; due_at: Date; overdue: boolean; status: string; escalation: string | null };
const SEV_TONE = { critical: "bad", high: "warn", medium: "info", low: "muted" } as const;

type CC = {
  day: string; data_label: string;
  orders: Record<string, number>; dispatch: Record<string, number>;
  exceptions: { open_by_severity: Record<string, number>; breaching_sla: number };
  finance_today_cents: Record<string, number>; finance_mtd_cents: Record<string, number>;
  targets: { monthly_income_target_cents: number; min_cash_reserve_cents: number };
  couriers: Record<string, number>; pipeline: Record<string, number>; agents: Record<string, number>; readiness: Record<string, number>;
  methodology: Record<string, string>;
};

export default async function HQ({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  // B68: opening the page refreshes the queue (idempotent), so a stopped worker is noticed even with no worker running. Its own
  // transaction: the page body also renders (and is discarded) for users the workspace guard denies, who may not refresh.
  await asUser((q) => q("select public.refresh_interventions()")).catch((e: { code?: string }) => { if (e.code !== "42501") throw e; });
  type Cont = { staffed: boolean; designation: { id: string; user_id: string; name: string | null; responsibilities: string[]; valid_until: string; last_drill_at: string | null } | null;
    handover: { id: string; status: string; unavailable_until: string; ack_due_at: string | null; drill: boolean; intake_restricted: boolean; pending_snapshot: Record<string, number> } | null;
    last_restored: { id: string; restored_at: string; drill: boolean; summary: { final_status: string; backup_actions: number } } | null; intake: { active: boolean; reason?: string } };
  const { hqOrg, cc, ext, escalations, breaching, interventions, orgQueue, couriers, staffRows, continuity } = await asUser(async (q) => ({
    hqOrg: (await myWorkspaces(q)).find((w) => w.persona === "hq")?.organization_id ?? null,
    continuity: await optional(q, "hq.continuity_status", null, (o) => o<{ c: Cont | null }>("select public.continuity_status() c")),
    orgQueue: await q<{ id: string; name: string; kind: string; verification_status: string; created_at: Date }>(
      "select id::text, name, kind, verification_status, created_at from public.organizations where kind in ('merchant','fleet','enterprise') and verification_status <> 'verified' order by created_at limit 20"),
    couriers: await optional(q, "hq.courier_onboarding_queue", null, (o) => o<{ user_id: string; display_name: string; organization_name: string; status: string; document_status: string; insurance_status: string; eligibility_expires_on: string | null; screening_status: string | null }>(
      "select user_id::text, display_name, organization_name, status, document_status, insurance_status, eligibility_expires_on::text, screening_status from public.courier_onboarding_queue() limit 20")),
    staffRows: await optional(q, "hq.staff", null, (o) => o<{ user_id: string; display_name: string; role: string }>(
      "select user_id::text, display_name, role from public.org_members((select id from public.organizations where kind = 'platform' order by created_at limit 1)) where status = 'active'")),
    interventions: await q<Iv>(
      `select id::text, source, severity, summary, business_impact, entity_kind, entity_id, owner_role, recommended_response, recovery_action,
              due_at, overdue, status, escalation from public.intervention_queue order by severity_rank, due_at limit 12`),
    cc: (await q<{ cc: CC }>("select public.command_center() cc"))[0]!.cc,
    ext: (await q<{ x: CommandCenterExtended }>("select public.command_center_extended() x"))[0]!.x,
    escalations: await q<{ id: string; agent_code: string; action: string; confidence: string; created_at: Date }>(
      "select r.id::text, agent_code, action, confidence, created_at from public.agent_runs r where status = 'escalated' and not exists (select 1 from public.agent_run_reviews v where v.run_id = r.id) order by created_at desc limit 5"),
    breaching: await q<{ id: string; kind: string; severity: string; order_id: string; due_at: Date }>(
      "select id::text, kind, severity, order_id::text, due_at from public.exceptions where status in ('open','acknowledged') order by due_at limit 6"),
  }));
  const cont = continuity?.[0]?.c ?? null, courierQueue = couriers ?? [], staff = staffRows ?? [];
  // A section that failed to load must not read as an empty one.
  const unavailable = [!continuity && "business continuity", !couriers && "courier onboarding queue", !staffRows && "staff list"].filter(Boolean);
  const mtd = cc.finance_mtd_cents, today = cc.finance_today_cents;
  const contributionToday = today.revenue! - today.courier_comp! - today.processing_and_insurance!;
  const contributionMtd = mtd.revenue! - mtd.courier_comp! - mtd.processing_and_insurance!;
  const opProfit = contributionMtd - mtd.fixed_costs_monthly!;
  const actionCount = cc.exceptions.breaching_sla + cc.dispatch.routes_unassigned! + cc.dispatch.offers_expiring_30m! + cc.agents.escalations_pending! + cc.orders.held_for_economics!;
  const label = cc.data_label === "simulated_ledger" ? "simulated" : "recorded";
  const brief = dailyBriefing(ext, { delivered: cc.orders.delivered_today!, revenueCents: today.revenue!, incomeTargetCents: cc.targets.monthly_income_target_cents });
  const week = weeklyReview(ext);
  const TONE = { good: "good", warn: "warn", bad: "bad", info: "info" } as const;
  return (
    <>
      <PageHeader title="Good morning." subtitle={`Founder command center for ${cc.day} (America/Chicago). Every figure is computed live from database records; nothing is a placeholder.`}>
        <DataLabel kind={label} />
      </PageHeader>
      {unavailable.length > 0 && <p role="alert" className="mb-4 text-sm text-red-300">Could not be loaded: {unavailable.join(", ")}. The rest of this page is current.</p>}
      <Flash sp={sp} />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="1 · Needs you now" className="lg:col-span-2" label="recorded">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Stat label="SLA breaches" value={cc.exceptions.breaching_sla} tone={cc.exceptions.breaching_sla ? "bad" : "good"} />
            <Stat label="Unassigned routes" value={cc.dispatch.routes_unassigned} tone={cc.dispatch.routes_unassigned ? "warn" : "good"} />
            <Stat label="Offers expiring" value={cc.dispatch.offers_expiring_30m} hint="next 30 min" />
            <Stat label="Agent escalations" value={cc.agents.escalations_pending} tone={cc.agents.escalations_pending ? "warn" : "good"} />
            <Stat label="Held (economics)" value={cc.orders.held_for_economics} />
          </div>
          <p className="mt-3 text-xs text-cloud/50">{actionCount === 0 ? "Nothing waiting on you." : `${actionCount} item(s) waiting.`} <Link className="text-signal" href="/app/ops">Open operations →</Link></p>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Table head={["Exception", "Sev", "Order", "Due"]} empty="No open exceptions." rows={breaching.map((x) => [x.kind.replaceAll("_", " "), <StatusBadge key="s" s={x.severity} />, short(x.order_id), when(x.due_at)])} />
            <Table head={["Agent", "Proposal", "Conf."]} empty="No escalations." rows={escalations.map((e) => [e.agent_code, e.action, Number(e.confidence).toFixed(2)])} />
          </div>
        </Card>
        <Card title={`Interventions · ${interventions.length}`} className="lg:col-span-3" label="recorded">
          {interventions.length === 0 ? <p className="text-sm text-cloud/50">Nothing needs a person right now.</p> : (
            <ul className="grid gap-3 md:grid-cols-2">
              {interventions.map((i) => (
                <li key={i.id} className="rounded-xl bg-carbon/40 p-3 ring-1 ring-cloud/10">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={SEV_TONE[i.severity as keyof typeof SEV_TONE] ?? "muted"}>{i.severity}</Badge>
                    <span className="text-sm font-medium">{i.summary}</span>
                    {i.overdue && <Badge tone="bad">overdue</Badge>}
                    {i.status !== "open" && <Badge tone="info">{i.status}</Badge>}
                  </div>
                  <p className="mt-1 text-xs text-cloud/70">{i.business_impact}</p>
                  <p className="mt-1 text-xs text-cloud/50">{i.entity_kind} {short(i.entity_id)} · owner {i.owner_role} · due {when(i.due_at)}</p>
                  <p className="mt-1 text-xs">→ {i.recommended_response} <span className="text-cloud/50">({i.recovery_action})</span></p>
                  {i.escalation && <p className="mt-1 text-xs text-rose-300">{i.escalation}</p>}
                  <div className="mt-2 flex flex-wrap gap-2">
                    {i.status !== "acknowledged" && (
                      <form action={acknowledgeIntervention} className="flex gap-1">
                        <input type="hidden" name="id" value={i.id} />
                        <input name="note" required minLength={3} placeholder="note" aria-label="Acknowledgement note" className="w-28" />
                        <Button>Acknowledge</Button>
                      </form>
                    )}
                    {staff.length > 0 && (
                      <form action={assignIntervention} className="flex gap-1">
                        <input type="hidden" name="id" value={i.id} />
                        <select name="user" aria-label="Assign to" defaultValue="">{[<option key="" value="" disabled>assign to…</option>, ...staff.map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name} ({m.role})</option>)]}</select>
                        <input type="hidden" name="note" value="assigned from command center" />
                        <Button variant="ghost">Assign</Button>
                      </form>
                    )}
                    <form action={resolveIntervention} className="flex gap-1">
                      <input type="hidden" name="id" value={i.id} />
                      <input name="note" required minLength={5} placeholder="what was done" aria-label="Resolution note" className="w-32" />
                      <Button variant="ghost">Resolve</Button>
                    </form>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {cont && (
          <Card title="Business continuity" className="lg:col-span-3" label="recorded">
            <div className="grid gap-3 md:grid-cols-4">
              <Stat label="Backup operator" value={cont.designation ? (cont.designation.name ?? short(cont.designation.user_id)) : "not staffed"} tone={cont.designation ? (cont.designation.last_drill_at ? "good" : "warn") : "bad"} />
              <Stat label="Drilled" value={cont.designation?.last_drill_at ? when(new Date(cont.designation.last_drill_at)) : "never"} />
              <Stat label="Handover" value={cont.handover ? cont.handover.status.replaceAll("_", " ") : "none open"} tone={cont.handover ? (cont.handover.status === "active" ? "good" : "bad") : undefined} />
              <Stat label="New intake" value={cont.intake.active ? "paused" : "open"} tone={cont.intake.active ? "bad" : "good"} />
            </div>
            {cont.intake.active && cont.intake.reason && <p className="mt-2 text-sm text-red-300">Intake paused: {cont.intake.reason}</p>}
            {cont.handover ? (
              <form action={continuityControl} className="mt-3 flex flex-wrap items-end gap-2">
                <input type="hidden" name="op" value="restore" /><input type="hidden" name="id" value={cont.handover.id} />
                <p className="w-full text-xs text-cloud/60">Absent until {when(new Date(cont.handover.unavailable_until))}{cont.handover.drill ? " (drill)" : ""}. Pending at start: {Object.entries(cont.handover.pending_snapshot).filter(([k]) => k !== "taken_at").map(([k, v]) => `${k.replaceAll("_", " ")} ${v}`).join(" · ")}</p>
                <label className="min-w-60! flex-1">Restoration note<input name="note" required minLength={5} /></label>
                <Button>Restore operations</Button>
              </form>
            ) : (
              <form action={continuityControl} className="mt-3 flex flex-wrap items-end gap-2">
                <input type="hidden" name="op" value="declare" />
                <label>Absent for (hours)<input name="hours" type="number" min={1} max={336} defaultValue={24} /></label>
                <label className="min-w-60! flex-1">Absence reason<input name="reason" required minLength={5} /></label>
                <label className="flex-row! items-center gap-1 text-xs"><input type="checkbox" name="drill" className="w-auto!" /> drill</label>
                <Button variant="ghost">Declare unavailable</Button>
              </form>
            )}
            <form action={continuityControl} className="mt-2 flex flex-wrap items-end gap-2">
              <input type="hidden" name="op" value="intake" /><input type="hidden" name="pause" value={cont.intake.active ? "0" : "1"} />
              <label className="min-w-60! flex-1">Intake reason<input name="reason" required minLength={5} /></label>
              <Button variant="ghost">{cont.intake.active ? "Reopen intake" : "Pause new intake"}</Button>
            </form>
            <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-signal">{cont.designation ? "Change or revoke the backup operator" : "Designate a backup operator"}</summary>
              {cont.designation && (
                <form action={continuityControl} className="mt-2 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="op" value="revoke" /><input type="hidden" name="id" value={cont.designation.id} />
                  <p className="w-full text-xs text-cloud/60">Responsibilities: {cont.designation.responsibilities.join(", ").replaceAll("_", " ")} · until {when(new Date(cont.designation.valid_until))}</p>
                  <label className="min-w-60! flex-1">Revocation reason<input name="reason" required minLength={5} /></label>
                  <Button variant="ghost">Revoke</Button>
                </form>
              )}
              <form action={continuityControl} className="mt-2 grid gap-2 md:grid-cols-4">
                <input type="hidden" name="op" value="designate" />
                <label className="md:col-span-2">Person (platform dispatcher or admin with MFA)<select name="user" required>{staff.filter((m) => m.role === "dispatcher" || m.role === "admin").map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name} ({m.role})</option>)}</select></label>
                <label>Valid for (days)<input name="days" type="number" min={1} max={180} defaultValue={30} /></label>
                <label>Designation reason<input name="reason" required minLength={5} /></label>
                <fieldset className="md:col-span-4 flex flex-wrap gap-3 text-xs"><legend className="text-xs text-cloud/60">Delegated responsibilities (never finance, pricing, payouts or permissions)</legend>
                  {["intervention_queue", "support_replies", "dispatch_planning", "exception_handling", "intake_control"].map((r) => <label key={r} className="flex-row! items-center gap-1"><input type="checkbox" name="responsibility" value={r} defaultChecked={r !== "intake_control"} className="w-auto!" /> {r.replaceAll("_", " ")}</label>)}
                </fieldset>
                <div><Button variant="ghost">Designate</Button></div>
              </form>
            </details>
            <p className="mt-2 text-xs text-cloud/45">No backup operator is staffed unless one is designated here, and a designation is only proven by a drill with that real person (R10). Declaring an absence without one pauses new on-demand intake; recurring commitments, returns and operations-entered orders continue. Delegations end with the absence window.</p>
          </Card>
        )}
        <Card title="Verification queue" className="lg:col-span-3" label="recorded">
          <Table head={["Organization", "Kind", "Status", "Since", "Decision"]} empty="No organizations awaiting verification." rows={orgQueue.map((o) => [o.name, o.kind, <StatusBadge key="s" s={o.verification_status} />, when(o.created_at),
            <form key="f" action={verifyOrganization} className="flex flex-wrap items-center gap-1"><input type="hidden" name="org" value={o.id} />
              <select name="status" defaultValue="verified" aria-label={`Outcome for ${o.name}`}><option value="verified">verified</option><option value="pending">pending</option><option value="rejected">rejected</option></select>
              <input name="note" required minLength={5} placeholder="what was checked" aria-label={`Verification note for ${o.name}`} /><Button variant="ghost">Record</Button></form>])} />
          <h3 className="mt-4 text-sm font-medium text-cloud/70">Couriers</h3>
          <Table head={["Courier", "Organization", "Status", "Documents", "Insurance", "Expires", "Screening", "Review", "Lifecycle"]} empty={couriers ? "No couriers awaiting review." : "The courier onboarding queue could not be loaded."} rows={courierQueue.map((c) => [c.display_name, c.organization_name,
            <StatusBadge key="s" s={c.status} />, c.document_status, c.insurance_status, c.eligibility_expires_on ?? "—", c.screening_status ?? "none",
            <form key="v" action={verifyCourier} className="flex flex-wrap items-center gap-1"><input type="hidden" name="user" value={c.user_id} />
              <select name="document" defaultValue="verified" aria-label={`Documents for ${c.display_name}`}>{["verified", "pending", "rejected"].map((x) => <option key={x}>{x}</option>)}</select>
              <select name="insurance" defaultValue="verified" aria-label={`Insurance for ${c.display_name}`}>{["verified", "pending", "rejected"].map((x) => <option key={x}>{x}</option>)}</select>
              <input name="expires" type="date" required aria-label={`Verification expires for ${c.display_name}`} /><Button variant="ghost">Record review</Button></form>,
            <form key="a" action={courierStatus} className="flex flex-wrap items-center gap-1"><input type="hidden" name="user" value={c.user_id} />
              <select name="status" defaultValue={c.status === "active" ? "suspended" : "active"} aria-label={`Status for ${c.display_name}`}>{["active", "inactive", "suspended"].filter((x) => x !== c.status).map((x) => <option key={x}>{x}</option>)}</select>
              <input name="reason" required minLength={3} placeholder="reason" aria-label={`Status reason for ${c.display_name}`} className="w-24" /><Button variant="ghost">Set</Button></form>])} />
          <p className="mt-2 text-xs text-cloud/45">Reviews here are manual attestations by Ziplogistics staff (no provider is connected, BLK-004). Activation requires verified documents and insurance that have not expired.</p>
          <details className="mt-3"><summary className="cursor-pointer text-sm text-signal">Create partner organization</summary>
            <form action={createPartner} className="mt-2 flex flex-wrap items-end gap-2">
              <label>Organization name<input name="name" required minLength={2} maxLength={120} /></label>
              <label>Kind<select name="kind" defaultValue="merchant"><option value="merchant">merchant</option><option value="fleet">fleet</option></select></label>
              <label>Owner email<input name="email" type="email" required /></label>
              <Button>Create organization</Button>
            </form>
          </details>
        </Card>
        {hqOrg && <TeamInvites team="hq" org={hqOrg} className="lg:col-span-3" />}
        <Card title="Couriers & capacity" label="recorded">
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Eligible couriers" value={cc.couriers.eligible} />
            <Stat label="Available today" value={cc.couriers.available_today} tone={cc.couriers.available_today ? "good" : "warn"} />
            <Stat label="Awaiting planning" value={cc.orders.awaiting_planning} />
            <Stat label="In flight" value={cc.orders.in_flight} />
          </div>
        </Card>
        <Card title="2 · Today" label={label}>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Orders submitted" value={cc.orders.created_today} />
            <Stat label="Delivered" value={cc.orders.delivered_today} tone="good" />
            <Stat label="Revenue" value={usd(today.revenue)} />
            <Stat label="Contribution" value={usd(contributionToday)} tone={contributionToday >= 0 ? "good" : "bad"} hint="after courier pay & variable costs" />
          </div>
        </Card>
        <Card title="3 · Month to date vs targets" label={label} className="lg:col-span-2">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Revenue" value={usd(mtd.revenue)} />
            <Stat label="Courier compensation" value={usd(mtd.courier_comp)} hint="excludes tips" />
            <Stat label="Fixed costs (month)" value={usd(mtd.fixed_costs_monthly)} />
            <Stat label="Operating profit" value={usd(opProfit)} tone={opProfit >= 0 ? "good" : "bad"} hint={`target owner income ${usd(cc.targets.monthly_income_target_cents)}/mo`} />
          </div>
          <p className="mt-3 text-xs text-cloud/50">Courier payable outstanding: {usd(mtd.courier_payable_outstanding)} · cash reserve floor {usd(cc.targets.min_cash_reserve_cents)}.
            Founder driving earnings are part of courier compensation and are not double-counted. <Link href="/app/simulator" className="text-signal">Model scenarios →</Link></p>
        </Card>
        <Card title="Daily briefing" className="lg:col-span-2" label={label}>
          <ul className="space-y-2 text-sm">{brief.map((b) => <li key={b.source} className="flex items-start gap-2"><Badge tone={TONE[b.tone]}>{b.tone}</Badge>
            <Link href={b.href} className="hover:text-signal">{b.text}</Link></li>)}</ul>
          <p className="mt-3 text-[11px] text-cloud/45">Rule-based from live records ({ext.source}); no AI inference is used to write this briefing.</p>
        </Card>
        <Card title="Today's money" label={label}>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Merchant receivables" value={usd(ext.money.merchant_receivables_cents)} />
            <Stat label="Courier payable" value={usd(ext.money.courier_payable_cents)} />
            <Stat label="Tips payable" value={usd(ext.money.tips_payable_cents)} hint="pass-through" />
            <Stat label="Return charges MTD" value={usd(ext.money.return_charges_mtd_cents)} hint={`${ext.money.returns_on_hold} held`} />
          </div>
          <Link href="/app/finance" className="mt-3 inline-block text-xs text-signal">Open finance →</Link>
        </Card>
        <Card title="Today's risks" label="recorded">
          <Table head={["Risk", "Count"]} rows={[["Routes failing economics", ext.risks.routes_failing_economics], ["Unassigned, starting ≤2 h", ext.risks.routes_starting_unassigned_2h],
            ["Failed orders awaiting recovery", ext.risks.failed_orders_open], ["SLA breaches", ext.risks.sla_breaches],
            ["Top merchant share (MTD)", ext.risks.merchant_concentration_top_share === null ? "—" : `${Math.round(ext.risks.merchant_concentration_top_share * 100)}%`],
            ["Courier eligibility expiring 30 d", ext.risks.courier_documents_expiring_30d]]} />
          <Link href="/app/ops" className="mt-3 inline-block text-xs text-signal">Open operations →</Link>
        </Card>
        <Card title="Today's opportunities" label="recorded">
          <Table head={["Opportunity", "Count"]} rows={[["Prospects interested / price-accepted", ext.opportunities.prospects_interested], ["Pilot commitments (recorded by a human)", ext.opportunities.pilot_commitments],
            ["Orders ready to consolidate", ext.opportunities.orders_awaiting_consolidation], ["Inbound interest (7 d)", ext.opportunities.inbound_interest_7d]]} />
          <Link href="/app/crm" className="mt-3 inline-block text-xs text-signal">Open CRM →</Link>
        </Card>
        <Card title="Founder income" label={label}>
          <Stat label="Founder driving pay MTD" value={usd(ext.founder_income.founder_driving_mtd_cents)} hint={`target ${usd(cc.targets.monthly_income_target_cents)}/mo — a target, not an achievement`} />
          <p className="mt-2 text-xs text-cloud/50">{ext.founder_income.basis}.</p>
          <Link href="/app/economics" className="mt-2 inline-block text-xs text-signal">Founder economics →</Link>
        </Card>
        <Card title="AI workforce" className="lg:col-span-2" label="recorded">
          <Table head={["Agent", "Enabled", "Runs today", "Denied", "Awaiting review"]} empty="No agents registered." rows={Object.entries(ext.ai_workforce).map(([k, a]) => [k,
            a.enabled ? <Badge key="e" tone="good">on</Badge> : <Badge key="e" tone="bad">killed</Badge>, a.runs_today, a.denied_today, a.escalated_open])} />
          <Link href="/app/agents" className="mt-3 inline-block text-xs text-signal">Open agents →</Link>
        </Card>
        <Card title={`Weekly review · ${week.period}`} label={label}>
          <Table head={["Measure", "Value"]} rows={week.rows} />
          <p className="mt-2 text-xs text-cloud/50">Success rate {week.successRate === null ? "—" : `${week.successRate}%`}; revenue − courier pay {usd(week.contributionBeforeVariableCents)} (before variable costs).</p>
        </Card>
        <Card title="4 · Pipeline" label="recorded">
          <Table head={["Stage", "Prospects"]} empty="No prospects yet." rows={Object.entries(cc.pipeline).map(([k, v]) => [<StatusBadge key={k} s={k} />, v])} />
        </Card>
        <Card title="5 · Pilot readiness" label="recorded">
          <Table head={["Status", "Items"]} rows={Object.entries(cc.readiness).map(([k, v]) => [<StatusBadge key={k} s={k} />, v])} />
          <Link href="/app/readiness" className="mt-3 inline-block text-xs text-signal">Open register →</Link>
        </Card>
        <Card title="Methodology" className="lg:col-span-2">
          <dl className="grid gap-2 text-xs text-cloud/60 md:grid-cols-2">{Object.entries(cc.methodology).map(([k, v]) => <div key={k}><dt className="font-semibold text-cloud/80">{k}</dt><dd>{v}</dd></div>)}</dl>
        </Card>
      </div>
    </>
  );
}
