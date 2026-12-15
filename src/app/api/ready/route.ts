import { NextResponse, type NextRequest } from "next/server";
import { withService } from "@/server/db";
import { env } from "@/server/env";
import { readiness } from "@/server/services/health";
import { correlationId, log } from "@/server/log";

// Readiness: configuration, database, schema version, worker heartbeat and outbox age. 503 when any check fails.
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  const cid = correlationId(req.headers.get("x-correlation-id"));
  const r = await readiness((sql, p) => withService(null, (q) => q(sql, p)), { envCheck: () => void env() }).catch((e: unknown) => ({
    ready: false, checks: [{ name: "readiness", ok: false, detail: (e as Error).message.slice(0, 120) }], at: new Date().toISOString(), version: "unknown" }));
  if (!r.ready) log.warn("not ready", { correlation_id: cid, failing: r.checks.filter((c) => !c.ok).map((c) => c.name) });
  return NextResponse.json(r, { status: r.ready ? 200 : 503, headers: { "x-correlation-id": cid, "cache-control": "no-store" } });
}
