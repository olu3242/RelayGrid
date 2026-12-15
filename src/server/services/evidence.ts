import type { Q } from "../db";
import { evidenceKey, validateEvidence, type EvidenceStore } from "../adapters/storage";

/** B26: validate -> store bytes (content-addressed) -> register the DB record (idempotent). Returns key + hash. */
export async function storeEvidence(q: Q, store: EvidenceStore, a: { orderId: string; kind: string; bytes: Buffer; contentType: string; expectedSha256?: string }) {
  const v = validateEvidence(a.bytes, a.contentType, a.expectedSha256);
  const [o] = await q<{ organization_id: string }>("select organization_id::text from public.delivery_orders where id = $1", [a.orderId]);
  if (!o) throw new Error("Order not visible.");
  const key = evidenceKey(o.organization_id, a.orderId, a.kind, v.sha256, v.contentType);
  await store.put(key, a.bytes, v.contentType);
  const [r] = await q<{ id: string }>("select public.register_evidence_object($1, $2, $3, $4, $5, $6)::text id",
    [a.orderId, key, v.sha256, v.contentType, a.bytes.length, store.backend]);
  return { id: r!.id, key, sha256: v.sha256 };
}

export interface ReconciliationReport { checked: number; missingBytes: string[]; hashMismatch: string[]; orphanFiles: string[] }

/**
 * Orphan reconciliation (service path). missing/hash-mismatched objects are logged on the record (evidence.missing event);
 * orphan files (bytes with no record, e.g. upload succeeded but the DB call failed) are reported, never auto-deleted.
 */
export async function reconcileEvidence(svc: Q, store: EvidenceStore): Promise<ReconciliationReport> {
  const rows = await svc<{ id: string; storage_path: string; sha256: string }>(
    "select id::text, storage_path, sha256 from public.evidence_objects where status = 'active' and backend = $1 order by storage_path", [store.backend]);
  const known = new Set(rows.map((r) => r.storage_path));
  const custody = await svc<{ storage_path: string }>("select distinct storage_path from public.custody_events where storage_path is not null");
  custody.forEach((c) => known.add(c.storage_path));
  const report: ReconciliationReport = { checked: rows.length, missingBytes: [], hashMismatch: [], orphanFiles: [] };
  const { createHash } = await import("node:crypto");
  for (const r of rows) {
    const b = await store.get(r.storage_path);
    if (!b) { report.missingBytes.push(r.storage_path); await svc("select public.log_evidence_reconciliation($1, $2)", [r.id, JSON.stringify({ problem: "missing_bytes" })]); continue; }
    if (createHash("sha256").update(b).digest("hex") !== r.sha256) {
      report.hashMismatch.push(r.storage_path);
      await svc("select public.log_evidence_reconciliation($1, $2)", [r.id, JSON.stringify({ problem: "hash_mismatch" })]);
    }
  }
  for (const f of await store.list("evidence")) if (!known.has(f)) report.orphanFiles.push(f);
  return report;
}

export interface RetentionReport { runId: string | null; dryRun: boolean; candidates: number; purged: string[]; failures: { path: string; error: string }[] }
type Tx = <T>(fn: (q: Q) => Promise<T>) => Promise<T>;

/**
 * Retention sweep (B36, L15). The database decides first: each object gets its own transaction in which
 * `mark_evidence_purged` re-checks retention, legal hold and open cases and locks the row; only then are the bytes deleted,
 * and the transaction commits after the delete succeeds. A refused purge deletes nothing; a failed delete rolls the
 * record back to active (retried next run). The residual case — bytes deleted, commit lost — is reported by
 * `reconcileEvidence` as missing bytes and raises the `evidence_missing` alert; held evidence is never deleted, because a
 * hold makes the row ineligible before any byte is touched (and `legal_hold and purged` is a table constraint).
 *
 * A real sweep runs only when `claim_evidence_retention_run` grants the day (switch on, one sweep per day across workers).
 * A dry run lists candidates and deletes nothing.
 */
export async function runRetention(tx: Tx, store: EvidenceStore, opts: { asOf?: Date; workerId: string; dryRun?: boolean }): Promise<RetentionReport> {
  const day = (opts.asOf ?? new Date()).toISOString().slice(0, 10);
  const dryRun = opts.dryRun ?? false;
  const report: RetentionReport = { runId: null, dryRun, candidates: 0, purged: [], failures: [] };
  report.runId = (await tx((q) => q<{ id: string | null }>("select public.claim_evidence_retention_run($1::date, $2, $3)::text id", [day, opts.workerId, dryRun])))[0]!.id;
  if (!report.runId) return report;
  const due = await tx((q) => q<{ id: string; storage_path: string }>(
    "select id::text, storage_path from public.evidence_retention_candidates($1::date) where backend = $2", [day, store.backend]));
  report.candidates = due.length;
  if (!dryRun) {
    for (const d of due) {
      try {
        await tx(async (q) => {
          await q("select public.mark_evidence_purged($1, $2::date)", [d.id, day]);
          await store.delete(d.storage_path);
        });
        report.purged.push(d.storage_path);
      } catch (e) {
        report.failures.push({ path: d.storage_path, error: String((e as Error).message).slice(0, 300) });
      }
    }
  }
  await tx((q) => q("select public.finish_evidence_retention_run($1, $2, $3, $4)", [report.runId, report.candidates, report.purged.length, JSON.stringify(report.failures)]));
  return report;
}
