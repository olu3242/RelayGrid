import { readdirSync } from "node:fs";
import path from "node:path";
import type { Q } from "@/server/db";

/** B33 readiness: every check is explicit; any failing check makes the instance not ready (HTTP 503). */
export interface Check { name: string; ok: boolean; detail: string }
export interface Readiness { ready: boolean; checks: Check[]; at: string; version: string }

export const appVersion = () => process.env.GIT_SHA ?? process.env.npm_package_version ?? "dev";

/** Tables, views or functions introduced by migrations; a missing one means the DB is behind this build. The newest migration must
 *  be represented (tests/unit/schema-sentinels.test.ts). */
export const SCHEMA_SENTINELS = ["public.courier_sync_receipts", "public.route_rescues", "public.identity_events", "public.ops_alerts", "public.evidence_objects", "public.payment_intents", "public.readiness_gate_decisions", "public.evidence_retention_runs",
  "public.scheduled_job_runs", "public.agent_improvement_proposals", "public.support_requests", "public.continuity_handovers", "app_private.bootstrap_platform", "public.fill_draft_coordinates", "public.organization_locations", "public.account_overview", "public.runtime_incidents", "public.outbound_messages", "public.late_risks", "public.tracking_photo", "public.onboarding_board", "public.insights", "public.ai_calls", "public.record_label_scan", "public.work_sessions"];

export function migrationFiles(root = process.cwd()) {
  try { return readdirSync(path.join(root, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort(); } catch { return []; }
}

export async function readiness(q: Q, opts: { workerStaleSeconds?: number; envCheck?: () => void } = {}): Promise<Readiness> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  try { opts.envCheck?.(); add("configuration", true, "environment validated"); } catch (e) { add("configuration", false, (e as Error).message); }
  try {
    const [r] = await q<{ ok: number }>("select 1 ok");
    add("database", r?.ok === 1, "query ok");
    const rows = await q<{ name: string; present: boolean }>("select n name, coalesce(to_regclass(n)::oid, to_regproc(n)::oid) is not null present from unnest($1::text[]) n", [SCHEMA_SENTINELS]);
    const missing = rows.filter((x) => !x.present).map((x) => x.name);
    add("schema", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `${SCHEMA_SENTINELS.length} sentinel objects present`);
    const [h] = await q<{ h: { workers: { age_seconds: number }[]; outbox: { dead: number; oldest_pending_seconds: number } } }>("select public.ops_health() h");
    const fresh = h!.h.workers.filter((w) => w.age_seconds <= (opts.workerStaleSeconds ?? 120));
    add("worker", fresh.length > 0, fresh.length ? `${fresh.length} worker(s) reporting` : "no fresh worker heartbeat");
    add("outbox", h!.h.outbox.oldest_pending_seconds <= 900, `oldest pending ${h!.h.outbox.oldest_pending_seconds}s, dead ${h!.h.outbox.dead}`);
  } catch (e) {
    add("database", false, `unreachable: ${(e as Error).message.slice(0, 120)}`);
  }
  return { ready: checks.every((c) => c.ok), checks, at: new Date().toISOString(), version: appVersion() };
}
