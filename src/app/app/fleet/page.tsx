import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when } from "../../_ui/ui";
import { TeamInvites } from "../team-invites";
import { TeamMembers } from "../team-members";
import { driverStatus, saveVehicle, vehicleControl } from "./actions";

type Driver = { user_id: string; display_name: string; status: string; document_status: string; insurance_status: string; eligibility_expires_on: string | null;
  verification_source: string; vehicle_label: string | null; routes_30d: number; completed_30d: number; earnings_30d_cents: string };
type Vehicle = { id: string; label: string; vehicle_type: string; capacity_parcels: number; max_weight_grams: number; plate_last4: string | null;
  insurance_expires_on: string | null; status: string; assigned_driver: string | null };

type FleetStatement = { opening_owed_cents: number; accrued_cents: number; paid_cents: number; closing_owed_cents: number; from: string; to: string;
  drivers: { driver: string; name: string; earned_cents: number; routes: number }[]; payouts: { id: string; amount_cents: number; status: string; hold_reason: string | null; created_at: string }[] };

export default async function Fleet({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => {
    const ws = (await myWorkspaces(q)).filter((w) => w.persona === "fleet");
    const org = ws.find((w) => w.organization_id === sp.org) ?? ws[0];
    if (!org) return null;
    const isAdmin = ["owner", "admin"].includes(org.role ?? "");
    return {
      org, isAdmin,
      drivers: await q<Driver>("select user_id::text, display_name, status, document_status, insurance_status, eligibility_expires_on::text, verification_source, vehicle_label, routes_30d, completed_30d, earnings_30d_cents::text from public.fleet_drivers($1)", [org.organization_id]),
      vehicles: await q<Vehicle>("select id::text, label, vehicle_type, capacity_parcels, max_weight_grams, plate_last4, insurance_expires_on::text, status, assigned_driver::text from public.fleet_vehicles where organization_id = $1 order by status = 'retired', label", [org.organization_id]),
      routes: await q<{ id: string; status: string; planned_start: Date; courier_user_id: string; courier_pay_cents: number | null }>(
        "select r.id::text, r.status, r.planned_start, r.courier_user_id::text, r.courier_pay_cents from public.routes r join public.courier_profiles cp on cp.user_id = r.courier_user_id where cp.organization_id = $1 order by r.planned_start desc limit 30", [org.organization_id]),
      statement: isAdmin ? (await q<{ s: FleetStatement }>("select public.fleet_statement($1, (now() at time zone 'America/Chicago')::date - 30, (now() at time zone 'America/Chicago')::date) s", [org.organization_id]))[0]!.s : null,
    };
  });
  if (!d) return <PageHeader title="Fleet partner" subtitle="You are not a member of a fleet organization." />;
  const name = new Map(d.drivers.map((x) => [x.user_id, x.display_name]));
  const earnings = d.drivers.reduce((a, x) => a + Number(x.earnings_30d_cents), 0);
  return (
    <>
      <PageHeader title={d.org.organization_name ?? "Fleet partner"} subtitle="Your drivers, vehicles, capacity and assigned routes. Fleet partners never see merchant order details beyond what an assignment requires." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Drivers" className="xl:col-span-2" label="recorded" actions={<Badge tone="info">{usd(earnings)} route pay · 30 days</Badge>}>
          <Table head={["Driver", "Status", "Documents", "Insurance", "Expires", "Vehicle", "Routes (30d)", "Route pay (30d)", ""]} empty="No drivers linked to your fleet."
            rows={d.drivers.map((c) => [c.display_name, <StatusBadge key="s" s={c.status} />, c.document_status, c.insurance_status,
              <span key="e">{c.eligibility_expires_on ?? "—"}{c.verification_source === "synthetic" && <Badge tone="warn">synthetic</Badge>}</span>,
              c.vehicle_label ?? "—", `${c.completed_30d}/${c.routes_30d}`, usd(Number(c.earnings_30d_cents)),
              d.isAdmin && c.status === "active" ? <form key="x" action={driverStatus} className="flex items-center gap-1"><input type="hidden" name="user" value={c.user_id} />
                <select name="status" aria-label={`New status for ${c.display_name}`} defaultValue="inactive"><option value="inactive">inactive</option><option value="suspended">suspended</option></select>
                <input name="reason" required minLength={3} placeholder="Reason" aria-label={`Reason for ${c.display_name}`} /><Button variant="ghost">Set</Button></form> : null])} />
          <p className="mt-2 text-xs text-cloud/45">Route pay is the guaranteed pay of completed routes (tips excluded). Activation is done by Ziplogistics operations after document and insurance verification; fleets can pause or suspend drivers.</p>
        </Card>
        {d.statement && <Card title="Fleet statement (30 days)" className="xl:col-span-2" label="simulated" actions={<Badge tone="info">{usd(d.statement.closing_owed_cents)} owed to you</Badge>}>
          <p className="mb-2 text-sm text-cloud/70">Opening {usd(d.statement.opening_owed_cents)} · earned {usd(d.statement.accrued_cents)} · paid {usd(d.statement.paid_cents)} · closing {usd(d.statement.closing_owed_cents)}</p>
          <Table label="Fleet earnings by driver" head={["Driver", "Earned", "Entries"]} empty="No fleet earnings settled in this period." rows={d.statement.drivers.map((x) => [x.name, usd(x.earned_cents), x.routes])} />
          <Table label="Fleet payouts" head={["Payout", "Amount", "Status", "Hold", "Created"]} empty="No payouts in this period." rows={d.statement.payouts.map((p) => [short(p.id), usd(p.amount_cents), <StatusBadge key="s" s={p.status.toLowerCase()} />, p.hold_reason ?? "", when(new Date(p.created_at))])} />
          <p className="mt-2 text-xs text-cloud/45">Your drivers&apos; route pay is owed to your fleet and paid to the fleet once settled and approved by Ziplogistics finance. Payouts are simulated (BLK-003): no money moves.</p>
        </Card>}
        <Card title="Vehicles" className="xl:col-span-2" label="recorded">
          <Table head={["Vehicle", "Type", "Capacity", "Plate", "Insurance", "Status", "Driver", ""]} empty="No vehicles registered."
            rows={d.vehicles.map((v) => [v.label, v.vehicle_type, `${v.capacity_parcels} parcels · ${Math.round(v.max_weight_grams / 453.592)} lb`, v.plate_last4 ? `…${v.plate_last4}` : "—",
              v.insurance_expires_on ?? "—", <StatusBadge key="s" s={v.status} />, v.assigned_driver ? name.get(v.assigned_driver) ?? short(v.assigned_driver) : "—",
              d.isAdmin && v.status !== "retired" ? <div key="c" className="flex flex-wrap gap-1">
                {v.status === "active" && <form action={vehicleControl} className="flex items-center gap-1"><input type="hidden" name="id" value={v.id} /><input type="hidden" name="op" value="assign" />
                  <select name="driver" defaultValue={v.assigned_driver ?? ""} aria-label={`Driver for ${v.label}`}><option value="">unassigned</option>{d.drivers.map((x) => <option key={x.user_id} value={x.user_id}>{x.display_name}</option>)}</select>
                  <Button variant="ghost">Assign</Button></form>}
                <form action={vehicleControl} className="flex items-center gap-1"><input type="hidden" name="id" value={v.id} />
                  <select name="op" aria-label={`Status for ${v.label}`} defaultValue={v.status === "active" ? "maintenance" : "active"}>{["active", "maintenance", "retired"].filter((s) => s !== v.status).map((s) => <option key={s} value={s}>{s}</option>)}</select>
                  <input name="reason" required minLength={3} placeholder="Reason" aria-label={`Reason for ${v.label}`} /><Button variant="ghost">Change</Button></form>
              </div> : null])} />
          {d.isAdmin && <form action={saveVehicle} className="mt-3 grid gap-2 md:grid-cols-4">
            <input type="hidden" name="org" value={d.org.organization_id!} />
            <label>Label<input name="label" required minLength={2} maxLength={60} /></label>
            <label>Type<select name="vehicle_type" defaultValue="van">{["bike", "cargo_bike", "car", "suv", "van"].map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
            <label>Parcels<input name="capacity_parcels" type="number" min={1} max={200} required defaultValue={20} /></label>
            <label>Max weight (lb)<input name="max_weight_lbs" type="number" min={3} max={3300} required defaultValue={500} /></label>
            <label>Plate (last 2–4)<input name="plate_last4" pattern="[A-Za-z0-9]{2,4}" /></label>
            <label>Insurance expires<input name="insurance_expires_on" type="date" /></label>
            <div className="flex items-end"><Button>Register vehicle</Button></div>
          </form>}
        </Card>
        {d.isAdmin && <TeamMembers team="fleet" org={d.org.organization_id!} className="xl:col-span-3" />}
        {d.isAdmin && <TeamInvites team="fleet" org={d.org.organization_id!} className="xl:col-span-2" />}
        <Card title="Routes" className="xl:col-span-2" label="recorded">
          <Table head={["Route", "Status", "Start", "Driver", "Pay"]} empty="No routes for your drivers yet." rows={d.routes.map((r) => [short(r.id), <StatusBadge key="s" s={r.status} />, when(r.planned_start), name.get(r.courier_user_id) ?? short(r.courier_user_id), usd(r.courier_pay_cents)])} />
        </Card>
      </div>
    </>
  );
}
