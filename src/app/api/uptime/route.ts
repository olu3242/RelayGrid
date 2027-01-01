import { NextResponse, type NextRequest } from "next/server";
import { withService } from "@/server/db";
import { readiness } from "@/server/services/health";
import { sendOutbound } from "@/server/services/outbound";
import { verifyUptimeKey } from "@/server/uptime-key";

export const dynamic = "force-dynamic";

/**
 * B108: called every few minutes by a monitor outside this system. The worker raises and sends alerts, so a stopped worker could
 * not report itself: this does it from the web app. 503 lets the monitor raise its own alarm when nothing here can be sent.
 */
export async function GET(req: NextRequest) {
  if (!verifyUptimeKey(req.headers.get("authorization"))) return new NextResponse(null, { status: 404 });
  try {
    const r = await withService(null, async (q) => { await q("select public.evaluate_alerts()"); await q("select public.queue_alert_messages()"); return readiness(q); });
    const messages = await sendOutbound();
    return NextResponse.json({ ok: r.ready, failing: r.checks.filter((c) => !c.ok).map((c) => c.name), messages }, { status: r.ready ? 200 : 503 });
  } catch { return NextResponse.json({ ok: false, failing: ["database"] }, { status: 503 }); }
}
