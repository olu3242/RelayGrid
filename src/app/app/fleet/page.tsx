import { asUser } from "@/server/auth";
import { Badge, Card, PageHeader, StatusBadge, Table, usd, short, when } from "../../_ui/ui";

export default async function Fleet() {
  const d = await asUser(async (q) => ({
    couriers: await q<{ user_id: string; status: string; vehicle_type: string; document_status: string; insurance_status: string; verification_source: string; eligibility_expires_on: string | null }>(
      "select user_id::text, status, vehicle_type, document_status, insurance_status, verification_source, eligibility_expires_on::text from public.courier_profiles order by user_id"),
    routes: await q<{ id: string; status: string; planned_start: Date; courier_user_id: string; courier_pay_cents: number | null }>(
      "select id::text, status, planned_start, courier_user_id::text, courier_pay_cents from public.routes order by planned_start desc limit 30"),
  }));
  return (
    <>
      <PageHeader title="Fleet partner" subtitle="Your couriers' readiness and assigned routes. Fleet partners never see merchant order details beyond what an assignment requires." />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Couriers" label="recorded">
          <Table head={["Courier", "Status", "Vehicle", "Documents", "Insurance", "Expires"]} empty="No couriers linked to your fleet." rows={d.couriers.map((c) => [
            short(c.user_id), <StatusBadge key="s" s={c.status} />, c.vehicle_type, c.document_status, c.insurance_status,
            <span key="e">{c.eligibility_expires_on ?? "—"}{c.verification_source === "synthetic" && <Badge tone="warn">synthetic</Badge>}</span>])} />
        </Card>
        <Card title="Routes" label="recorded">
          <Table head={["Route", "Status", "Start", "Courier", "Pay"]} empty="No routes visible." rows={d.routes.map((r) => [short(r.id), <StatusBadge key="s" s={r.status} />, when(r.planned_start), short(r.courier_user_id), usd(r.courier_pay_cents)])} />
        </Card>
      </div>
    </>
  );
}
