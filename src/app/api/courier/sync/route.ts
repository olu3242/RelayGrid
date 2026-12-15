import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getSession } from "@/server/auth";
import { withUser } from "@/server/db";
import { storeFromEnv } from "@/server/adapters/storage";
import { applyCourierEvent, SyncEvent } from "@/server/services/courier-sync";
import { hit } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

const Body = z.object({ events: z.array(SyncEvent).min(1).max(25) });

/** B25: replay the device queue in capture order; one transaction per event; per-event results drive the client state. */
export async function POST(req: NextRequest) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: "signed out" }, { status: 401 });
  const rl = await hit("courier_sync_user", s.sub);
  if (!rl.allowed) return NextResponse.json({ error: "too many sync batches" }, { status: 429, headers: { "retry-after": String(rl.retryAfterSeconds) } });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid batch", issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  const store = storeFromEnv();
  const results = [];
  for (const e of parsed.data.events) {
    results.push(await withUser({ sub: s.sub, email: s.email, aal: s.aal }, (q) => applyCourierEvent(q, store, s.sub, e))
      .catch((err: Error) => ({ clientEventId: e.clientEventId, status: "retry" as const, message: err.message })));
  }
  return NextResponse.json({ results, serverTime: new Date().toISOString() });
}
