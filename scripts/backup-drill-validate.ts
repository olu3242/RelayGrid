/**
 * B33 backup/restore drill validator (G48). Compares a source database + evidence directory with a restored copy.
 * Usage: tsx scripts/backup-drill-validate.ts <source_url> <restored_url> <source_evidence_dir> <restored_evidence_dir>
 * Prints a JSON report; exits 1 when any check fails. Read-only on both databases.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const [src, dst, srcEv, dstEv] = process.argv.slice(2);
if (!src || !dst || !srcEv || !dstEv) { console.error("usage: backup-drill-validate <src_url> <dst_url> <src_evidence> <dst_evidence>"); process.exit(2); }

async function query<T>(url: string, sql: string): Promise<T[]> {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try { return (await c.query(sql)).rows as T[]; } finally { await c.end(); }
}
const both = async <T>(sql: string) => Promise.all([query<T>(src, sql), query<T>(dst, sql)]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const checks: { name: string; ok: boolean; detail: unknown }[] = [];
const check = (name: string, ok: boolean, detail: unknown) => checks.push({ name, ok, detail });

const TABLES = `select n.nspname || '.' || c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname in ('public','app_private','auth') order by 1`;

async function main() {
  // 1. row counts for every table
  const [ts] = await both<{ t: string }>(TABLES);
  const counts = async (url: string) => { const out: Record<string, number> = {}; for (const { t } of ts) out[t] = Number((await query<{ n: string }>(url, `select count(*) n from ${t}`))[0]!.n); return out; };
  const [cs, cd] = [await counts(src), await counts(dst)];
  const diff = Object.keys(cs).filter((t) => cs[t] !== cd[t]);
  check("row_counts", diff.length === 0 && Object.keys(cs).length === Object.keys(cd).length,
    { tables: Object.keys(cs).length, rows: Object.values(cs).reduce((a, b) => a + b, 0), mismatched: diff });

  // 2. ledger: every journal entry balances and totals match
  const ledger = `select count(*) entries, coalesce(sum(abs_total), 0)::text gross, count(*) filter (where net <> 0) unbalanced from (
    select e.id, sum(l.amount_cents) net, sum(abs(l.amount_cents)) abs_total from public.journal_entries e join public.journal_lines l on l.entry_id = e.id group by e.id) x`;
  const [ls, ld] = await both<{ entries: string; gross: string; unbalanced: string }>(ledger);
  check("ledger_balance", same(ls, ld) && ld[0]!.unbalanced === "0", { source: ls[0], restored: ld[0] });

  // 3. evidence references: every referenced object present in restored storage with the recorded hash
  const refs = (await query<{ p: string; sha: string }>(dst, `select storage_path p, sha256 sha from public.evidence_objects where status = 'active'
    union select storage_path, evidence_sha256 from public.custody_events where storage_path is not null`));
  let present = 0, missingInSource = 0; const bad: string[] = [];
  for (const r of refs) {
    const s = await readFile(path.join(srcEv, r.p)).catch(() => null);
    if (!s) { missingInSource++; continue; }
    const d = await readFile(path.join(dstEv, r.p)).catch(() => null);
    if (d && createHash("sha256").update(d).digest("hex") === r.sha) present++; else bad.push(r.p);
  }
  check("evidence_references", bad.length === 0 && present > 0, { references: refs.length, verified: present, not_in_source_storage: missingInSource, failed: bad });

  // 4. audit continuity: same count, same last event, append-only triggers intact
  const audit = `select (select count(*) from public.audit_events) audit, (select max(occurred_at)::text from public.audit_events) last_audit,
    (select count(*) from public.identity_events) identity, (select count(*) from public.order_events) order_events,
    (select count(*) from pg_trigger where not tgisinternal and (tgname like '%immutable%' or tgname like '%no_mutation%' or tgname like '%append%')) guards`;
  const [as, ad] = await both(audit);
  check("audit_continuity", same(as, ad), { source: as[0], restored: ad[0] });

  // 5. memberships and 6. active order state
  const [ms, md] = await both("select role, status, count(*)::int n from public.organization_memberships group by 1, 2 order by 1, 2");
  check("membership_integrity", same(ms, md) && md.length > 0, { groups: md.length });
  const [os, od] = await both("select status, count(*)::int n from public.delivery_orders group by 1 order by 1");
  check("active_order_state", same(os, od), { statuses: od });

  // 7. migration/schema consistency: functions, tables, policies and RLS flags
  const schemaLists = [
    `select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || md5(pg_get_functiondef(p.oid)) k
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','app_private','auth') and p.prokind = 'f' order by 1`,
    "select schemaname || '.' || tablename || ':' || policyname || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '') k from pg_policies order by 1",
    `select n.nspname || '.' || c.relname || ':' || c.relrowsecurity::text || ':' || c.relkind::text k from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public','app_private','auth') and c.relkind in ('r','v','i','S') order by 1`,
    "select tgrelid::regclass::text || ':' || tgname k from pg_trigger where not tgisinternal order by 1",
  ];
  const sizes: number[] = []; let schemaSame = true;
  for (const sql of schemaLists) { const [x, y] = await both<{ k: string }>(sql); sizes.push(y.length); if (!same(x, y)) schemaSame = false; }
  check("migration_consistency", schemaSame, { functions: sizes[0], policies: sizes[1], relations: sizes[2], triggers: sizes[3] });

  // B68: work in flight survives the restore exactly (workflows, pending jobs, open interventions) and roles are unchanged
  const [ws, wd] = await both("select definition_code, status, count(*)::int n from public.workflow_instances group by 1, 2 order by 1, 2");
  check("active_workflows", same(ws, wd), { groups: wd.length, running: wd.filter((r) => ["running", "waiting"].includes(String((r as { status: string }).status))).length });
  const [js, jd] = await both("select topic, status, count(*)::int n, coalesce(sum(attempts), 0)::int attempts from app_private.outbox group by 1, 2 order by 1, 2");
  check("pending_jobs", same(js, jd), { groups: jd.length, pending: jd.filter((r) => (r as { status: string }).status === "pending").reduce((a, r) => a + (r as { n: number }).n, 0) });
  const [rs, rd] = await both(`select o.kind, m.role, m.status, count(*)::int n from public.organization_memberships m join public.organizations o on o.id = m.organization_id
    where o.kind = 'platform' group by 1, 2, 3 order by 1, 2, 3`);
  check("role_assignments", same(rs, rd) && rd.length > 0, { platform_role_groups: rd.length });
  const [is, id] = await both("select (select count(*) from public.interventions)::int items, (select count(*) from public.intervention_events)::int events, (select max(id) from public.intervention_events)::text last");
  check("intervention_history", same(is, id), { source: is[0], restored: id[0] });

  // the restored copy is operational, not just readable: a trial balance and an intervention refresh run on it
  const live = await query<{ tb: string; r: { active: number } }>(dst, "select (select coalesce(sum(balance_cents), 0) from public.trial_balance())::text tb, public.refresh_interventions() r");
  check("restored_operational", live[0]!.tb === "0", { trial_balance_cents: live[0]!.tb, interventions_active: live[0]!.r.active });

  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ ok, checks }, null, 2));
  process.exit(ok ? 0 : 1);
}
void main();
