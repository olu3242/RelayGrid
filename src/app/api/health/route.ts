import { NextResponse, type NextRequest } from "next/server";
import { appVersion } from "@/server/services/health";
import { correlationId } from "@/server/log";

// Liveness only: the process is up. No database or secrets touched; safe to poll frequently.
export const dynamic = "force-dynamic";
export function GET(req: NextRequest) {
  const cid = correlationId(req.headers.get("x-correlation-id"));
  return NextResponse.json({ status: "ok", version: appVersion(), uptime_seconds: Math.round(process.uptime()) }, { headers: { "x-correlation-id": cid, "cache-control": "no-store" } });
}
