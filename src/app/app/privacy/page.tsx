import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { decideErasure, requestErasure, retryErasureTask } from "./actions";

export const dynamic = "force-dynamic";

type Req = { id: string; kind: string; status: string; created_at: string; due_at: string; decision_note: string | null; result: Record<string, unknown> };
type Task = { id: string; privacy_request_id: string; kind: string; target_id: string; status: string; hold_reason: string | null; attempts: number; last_error: string | null; outcome: string | null; not_before: string };
type Queue = { id: string; kind: string; status: string; user_email: string | null; reason: string | null; due_at: string; created_at: string; blockers: string[] };

// B45: every signed-in person's privacy page (export, erasure request); platform owner/admin also see the review queue.
export default async function Privacy({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { mine, queue, tasks } = await asUser(async (q) => ({
    mine: await q<Req>("select id::text, kind, status, created_at, due_at, decision_note, result from public.privacy_requests where user_id = (select auth.uid()) order by created_at desc"),
    queue: await q<Queue>("select id::text, kind, status, user_email, reason, due_at, created_at, blockers from public.privacy_request_queue()"),
    tasks: await q<Task>("select id::text, privacy_request_id::text, kind, target_id, status, hold_reason, attempts, last_error, outcome, not_before from public.erasure_tasks order by (status = 'completed'), id desc limit 100"),
  }));
  const openErasure = mine.some((r) => r.kind === "erasure" && r.status === "received");
  const reviewing = queue.length > 0;
  return (
    <>
      <PageHeader title="Privacy & your data" subtitle="Download what Ziplogistics holds about you, or ask us to erase it. Records the law requires us to keep (payments, tax, audit) are kept without your contact details." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Download your data" label="recorded">
          <p className="text-sm text-cloud/70">A JSON file with your account, profile, memberships, your own deliveries, notification choices, sign-in history and, for couriers, eligibility and payouts. The download is logged; its contents are not stored.</p>
          <a className="mt-4 inline-block rounded-lg bg-signal px-4 py-2 text-sm font-semibold text-carbon" href="/app/privacy/export" download>Download my data (JSON)</a>
        </Card>
        <Card title="Erase my personal data" label="recorded">
          {openErasure ? <p role="status" className="text-sm text-cloud/70"><Badge tone="warn">in review</Badge> Your erasure request is being reviewed.</p> : (
            <form action={requestErasure} className="grid gap-3">
              <p className="text-sm text-cloud/70">Your profile, delivery addresses and contact details are replaced; your account is closed and cannot be reopened. Open deliveries, routes or payouts must finish first.</p>
              <label>Reason (optional)<textarea name="reason" rows={2} maxLength={500} /></label>
              <label className="flex-row! items-center gap-2"><input type="checkbox" name="confirm" className="w-auto!" /> I understand my account will be closed permanently</label>
              <Button variant="danger">Request erasure</Button>
            </form>)}
        </Card>
        <Card title="Your requests" className="xl:col-span-2" label="recorded">
          <Table head={["Requested", "Kind", "Status", "Respond by", "Decision"]} empty="No requests yet." rows={mine.map((r) => [when(r.created_at), r.kind, <StatusBadge key="s" s={r.status} />, r.status === "received" ? when(r.due_at) : "—", r.decision_note ?? "—"])} />
        </Card>
        {reviewing && (
          <Card title="Privacy request queue (owner/admin)" className="xl:col-span-2" label="recorded">
            <Table head={["Requested", "Person", "Kind", "Status", "Respond by", "Blockers", "Decide"]} rows={queue.map((r) => [when(r.created_at), r.user_email ?? "—", r.kind, <StatusBadge key="s" s={r.status} />, when(r.due_at),
              r.blockers.length ? r.blockers.join("; ") : "none",
              r.status === "received" && r.kind === "erasure" ? (
                <form key="d" action={decideErasure} className="flex min-w-[22rem] flex-wrap items-end gap-2">
                  <input type="hidden" name="id" value={r.id} />
                  <label className="min-w-40! flex-1">Decision note<input name="note" required minLength={10} /></label>
                  <Button name="decision" value="approve" disabled={r.blockers.length > 0}>Erase</Button>
                  <Button name="decision" value="refuse" variant="ghost">Refuse</Button>
                </form>) : "—"])} />
            <p className="mt-2 text-xs text-cloud/50">Decisions need a privileged session and a note; nobody decides their own request. Approval queues the identity-provider account and evidence files as erasure tasks below.</p>
          </Card>)}
        {reviewing && (
          <Card title="Erasure tasks (owner/admin)" className="xl:col-span-2" label="recorded">
            <Table label="Erasure tasks" head={["Request", "Kind", "Target", "Status", "Hold / outcome", "Attempts", "Last error", "Recover"]} empty="No erasure tasks."
              rows={tasks.map((t) => [t.privacy_request_id.slice(0, 8), t.kind.replace("_", " "), t.target_id.slice(0, 8), <StatusBadge key="s" s={t.status} />,
                t.hold_reason ?? t.outcome ?? (t.status === "completed" ? "done" : `next run ${when(t.not_before)}`), String(t.attempts), t.last_error ?? "—",
                t.status === "dead" ? (
                  <form key="r" action={retryErasureTask} className="flex min-w-[16rem] items-end gap-2">
                    <input type="hidden" name="id" value={t.id} />
                    <label className="min-w-40! flex-1">Note<input name="note" required minLength={10} /></label>
                    <Button variant="ghost">Retry</Button>
                  </form>) : "—"])} />
            <p className="mt-2 text-xs text-cloud/50">The worker runs these: evidence under legal hold, on an open order or case, or inside its retention window is held and resumes when the hold ends. Failed tasks retry with backoff and, after 5 attempts, open a privacy intervention.</p>
          </Card>)}
      </div>
    </>
  );
}
