import { asUser } from "@/server/auth";
import { READINESS_EVIDENCE } from "@/domains/readiness/evidence";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { decideGate, setStatus } from "./actions";

type Item = { code: string; category: string; title: string; status: string; evidence: string | null; evidence_ref: string | null; verified_at: Date | null;
  required_environment: string; environment: string | null; commit_sha: string | null; expires_at: Date | null; corrective_action: string | null; gap: string | null };
type Gate = { code: string; title: string; prerequisite: string | null; satisfied: number; total: number; missing: { item: string; reason: string }[];
  prerequisite_go: boolean; eligible: boolean; decision: string; decided_at: string | null; note: string };

export default async function Readiness({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { items, gates } = await asUser(async (q) => ({
    items: await q<Item>(`select code, category, title, status, evidence, evidence_ref, verified_at, required_environment, environment, commit_sha, expires_at,
      corrective_action, case when status <> 'PASS' then null when expires_at <= now() then 'expired'
        when (array_position(array['local','ci','staging','production'], environment)) < array_position(array['local','ci','staging','production'], required_environment)
        then 'needs ' || required_environment end gap from public.readiness_items order by code`),
    gates: (await q<{ g: Gate[] }>("select public.readiness_gate_status() g"))[0]!.g,
  }));
  const counts = items.reduce<Record<string, number>>((a, i) => ({ ...a, [i.status]: (a[i.status] ?? 0) + 1 }), {});
  const commit = process.env.GIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "";
  // only what automated tests can show is filled in; the status itself is never preselected
  const draft = (i: Item) => (i.required_environment === "ci" && i.status === "NOT_TESTED" ? { evidence: `Automated tests pass in CI: ${READINESS_EVIDENCE[i.code]?.proof.join(", ")}`, ref: "GitHub Actions run of this commit", environment: "ci", commit } : null);
  return (
    <>
      <PageHeader title="Pilot readiness" subtitle="Evidence-gated register (R01–R70) and GO/NO-GO gates. PASS needs written evidence, the environment and commit it came from, and an expiry. Eligibility is computed; a GO is only ever a recorded human decision." />
      <Flash sp={sp} />
      <Card title="GO / NO-GO gates" label="recorded">
        <Table label="GO / NO-GO gates" head={["Gate", "Evidence", "Missing", "Decision", "Record"]} rows={gates.map((g) => [
          <span key="t"><div className="font-semibold">{g.title}</div><div className="text-xs text-cloud/50">{g.note}{g.prerequisite && ` · after ${g.prerequisite}${g.prerequisite_go ? "" : " (no GO yet)"}`}</div></span>,
          `${g.satisfied}/${g.total}`,
          <span key="m" className="text-xs text-cloud/60">{g.missing.slice(0, 6).map((m) => `${m.item} ${m.reason}`).join(" · ")}{g.missing.length > 6 && ` · +${g.missing.length - 6} more`}</span>,
          <span key="d"><Badge tone={g.decision === "GO" ? "good" : "warn"}>{g.decision.replace("_", "-")}</Badge>{g.eligible && g.decision !== "GO" && <div className="text-xs text-signal">eligible</div>}{g.decided_at && <div className="text-xs text-cloud/40">{when(new Date(g.decided_at))}</div>}</span>,
          <form key="f" action={decideGate} className="flex min-w-[28rem] gap-1"><input type="hidden" name="gate" value={g.code} />
            <select name="decision" aria-label={`Decision for ${g.title}`} defaultValue="NO_GO" className="w-32!"><option value="NO_GO">NO-GO</option><option value="GO">GO</option></select>
            <input name="rationale" aria-label={`Rationale for ${g.title}`} placeholder="rationale (≥ 20 chars)" /><input name="commit" aria-label={`Commit for ${g.title}`} placeholder="commit SHA" className="w-32!" /><Button variant="ghost">Record</Button></form>,
        ])} />
      </Card>
      <Card title={Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(" · ")} label="recorded">
        <Table label="Readiness items" head={["Code", "Item", "Needs", "Status", "Evidence", "Update"]} rows={items.map((i) => [
          i.code, <span key="t"><div>{i.title}</div><div className="text-xs text-cloud/40">{i.category}</div>
            <details className="mt-1 max-w-sm text-xs text-cloud/70"><summary className="cursor-pointer text-signal">What supports this</summary>
              {READINESS_EVIDENCE[i.code]?.proof.length ? <ul className="my-1">{READINESS_EVIDENCE[i.code]!.proof.map((p) => <li key={p} className="font-mono break-all">{p}</li>)}</ul> : <p className="my-1">Nothing in the software can show this.</p>}
              <p>Still to do: {READINESS_EVIDENCE[i.code]?.left}</p></details></span>, i.required_environment,
          <span key="s"><StatusBadge s={i.status} />{i.gap && <div className="text-xs text-amber-300">{i.gap}</div>}</span>,
          <span key="e" className="text-xs text-cloud/60">{i.evidence}{i.evidence_ref && <div className="text-cloud/40">{i.evidence_ref}</div>}
            {i.environment && <div className="text-cloud/40">{i.environment} · {i.commit_sha}</div>}
            {i.verified_at && <div className="text-cloud/40">verified {when(i.verified_at)}{i.expires_at && ` · expires ${when(i.expires_at)}`}</div>}
            {i.corrective_action && <div className="text-amber-300/80">fix: {i.corrective_action}</div>}</span>,
          <form key="u" action={setStatus} className="grid min-w-96 grid-cols-2 gap-1"><input type="hidden" name="code" value={i.code} />
            <select name="status" aria-label={`Status for ${i.code}`} defaultValue={i.status}>{["NOT_TESTED", "PASS", "FAIL", "BLOCKED", "NOT_APPLICABLE"].map((s) => <option key={s}>{s}</option>)}</select>
            <select name="environment" aria-label={`Evidence environment for ${i.code}`} defaultValue={i.environment ?? draft(i)?.environment ?? ""}><option value="">environment…</option>{["local", "ci", "staging", "production"].map((s) => <option key={s}>{s}</option>)}</select>
            <input name="evidence" aria-label={`Evidence for ${i.code}`} placeholder="evidence (≥ 20 chars for PASS)" defaultValue={draft(i)?.evidence} className="col-span-2" />
            <input name="commit" aria-label={`Commit for ${i.code}`} placeholder="commit SHA" defaultValue={draft(i)?.commit} /><input name="expires" type="date" aria-label={`Expiry for ${i.code}`} />
            <input name="ref" aria-label={`Reference for ${i.code}`} placeholder="link / ref" defaultValue={draft(i)?.ref} /><input name="scope" aria-label={`Scope for ${i.code}`} placeholder="scope" />
            <input name="corrective" aria-label={`Corrective action for ${i.code}`} placeholder="corrective action (FAIL)" className="col-span-2" />
            <Button variant="ghost">Save</Button></form>,
        ])} />
      </Card>
    </>
  );
}
