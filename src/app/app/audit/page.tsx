import { asUser } from "@/server/auth";
import { CORRELATION } from "@/server/context";
import { Badge, Button, Card, PageHeader, Table, when } from "../../_ui/ui";

export const dynamic = "force-dynamic";

type Audit = { id: string; occurred_at: string; organization: string | null; actor: string | null; action: string; entity_type: string; entity_id: string | null; correlation_id: string | null };
type OrderEvent = { id: string; created_at: string; order_id: string; event: string; to_status: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim().slice(0, 120) : "");
const likePrefix = (s: string) => `${s.replace(/[\\%_]/g, (c) => "\\" + c)}%`;

/**
 * B47: audit trail viewer. Rows come straight from public.audit_events under RLS (platform staff: platform records; org
 * owners/admins: their organization), so this page adds no access of its own. Search by request correlation id (B39) to see
 * every audit and order event one request or worker job produced, or filter by action prefix and entity id.
 */
export default async function AuditTrail({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const corr = one(sp.correlation), action = one(sp.action), entity = one(sp.entity);
  const badCorr = corr !== "" && !CORRELATION.test(corr);
  const { rows, orderEvents } = await asUser(async (q) => {
    const rows = badCorr ? [] : await q<Audit>(
      `select a.id::text, a.occurred_at, o.name organization,
              case when a.actor_user_id is null then 'system' else coalesce(p.display_name, a.actor_user_id::text) end actor,
              a.action, a.entity_type, a.entity_id, a.correlation_id
         from public.audit_events a
         left join public.organizations o on o.id = a.organization_id
         left join public.profiles p on p.id = a.actor_user_id
        where ($1::text is null or a.correlation_id = $1)
          and ($2::text is null or a.action like $2)
          and ($3::text is null or a.entity_id = $3)
        order by a.occurred_at desc, a.id desc limit 100`,
      [corr || null, action ? likePrefix(action) : null, entity || null]);
    const orderEvents = corr && UUID.test(corr)
      ? await q<OrderEvent>("select id::text, created_at, order_id::text, event, to_status from public.order_events where correlation_id = $1::uuid order by created_at, id limit 100", [corr])
      : [];
    return { rows, orderEvents };
  });
  return (
    <>
      <PageHeader title="Audit trail" subtitle="Every privileged change, who made it and which request or worker job it came from. Read-only; rows are never edited or deleted." />
      <Card title="Search" label="recorded">
        <form className="grid gap-3 sm:grid-cols-3" role="search">
          <label>Correlation id<input name="correlation" defaultValue={corr} placeholder="x-correlation-id or log line"
            aria-invalid={badCorr || undefined} aria-describedby={badCorr ? "corr-err" : undefined} /></label>
          <label>Action starts with<input name="action" defaultValue={action} placeholder="e.g. privacy." /></label>
          <label>Entity id<input name="entity" defaultValue={entity} /></label>
          <div className="sm:col-span-3"><Button type="submit">Search</Button></div>
        </form>
        {badCorr && <p id="corr-err" role="alert" className="mt-2 text-sm text-rose-200">A correlation id is 8–80 letters, digits, dots, dashes or underscores.</p>}
      </Card>
      <div className="mt-4 grid gap-4">
        <Card title={`Audit events (${rows.length}${rows.length === 100 ? ", newest 100" : ""})`} label="recorded">
          <Table label="Audit events" head={["When", "Organization", "Actor", "Action", "Entity", "Correlation"]} empty="No audit events match."
            rows={rows.map((r) => [when(r.occurred_at), r.organization ?? "platform", r.actor ?? "—", <code key="a" className="text-xs">{r.action}</code>,
              <span key="e" className="text-xs">{r.entity_type}{r.entity_id ? ` · ${r.entity_id}` : ""}</span>,
              r.correlation_id
                ? <a key="c" className="text-xs text-signal underline" href={`/app/audit?correlation=${encodeURIComponent(r.correlation_id)}`}>{r.correlation_id}</a>
                : <Badge key="c" tone="info">none</Badge>])} />
        </Card>
        {corr && UUID.test(corr) && (
          <Card title={`Order events with this correlation (${orderEvents.length})`} label="recorded">
            <Table label="Order events" head={["When", "Order", "Event"]} empty="No order events carry this correlation id."
              rows={orderEvents.map((e) => [when(e.created_at), <code key="o" className="text-xs">{e.order_id}</code>, `${e.event} → ${e.to_status}`])} />
          </Card>)}
      </div>
    </>
  );
}
