import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, when } from "../../_ui/ui";
import { setStatus } from "./actions";

export default async function Readiness({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const items = await asUser((q) => q<{ code: string; category: string; title: string; status: string; evidence: string | null; evidence_ref: string | null; verified_at: Date | null }>(
    "select code, category, title, status, evidence, evidence_ref, verified_at from public.readiness_items order by code"));
  const counts = items.reduce<Record<string, number>>((a, i) => ({ ...a, [i.status]: (a[i.status] ?? 0) + 1 }), {});
  return (
    <>
      <PageHeader title="Pilot readiness" subtitle="Evidence-gated register. PASS requires written evidence and a named verifier (database constraint); missing evidence is never converted to PASS." />
      <Flash sp={sp} />
      <Card title={Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(" · ")} label="recorded">
        <Table head={["Code", "Area", "Item", "Status", "Evidence", "Update"]} rows={items.map((i) => [
          i.code, i.category, i.title, <StatusBadge key="s" s={i.status} />,
          <span key="e" className="text-xs text-cloud/60">{i.evidence}{i.evidence_ref && <div className="text-cloud/40">{i.evidence_ref}</div>}{i.verified_at && <div className="text-cloud/40">verified {when(i.verified_at)}</div>}</span>,
          <form key="u" action={setStatus} className="flex min-w-80 gap-1"><input type="hidden" name="code" value={i.code} />
            <select name="status" defaultValue={i.status} className="w-36!">{["NOT_TESTED", "PASS", "FAIL", "BLOCKED", "NOT_APPLICABLE"].map((s) => <option key={s}>{s}</option>)}</select>
            <input name="evidence" placeholder="evidence (≥ 20 chars for PASS)" /><input name="ref" placeholder="link / ref" className="w-28!" /><Button variant="ghost">Save</Button></form>,
        ])} />
      </Card>
    </>
  );
}
