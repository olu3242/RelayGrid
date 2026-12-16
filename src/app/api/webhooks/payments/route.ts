import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { withService } from "@/server/db";
import { verifyWebhook } from "@/server/adapters/payments";

export const dynamic = "force-dynamic";

const Event = z.object({ id: z.string().min(3).max(200), type: z.string().min(3).max(80), intent_id: z.uuid().optional(), payout_id: z.uuid().optional(),
  to: z.string().max(30), amount_cents: z.number().int().positive().optional(), provider_ref: z.string().max(120).optional() });

/**
 * Provider webhook (simulated provider only). Signature is verified before anything is stored; without
 * PAYMENTS_WEBHOOK_SECRET the endpoint refuses (503) rather than accepting unsigned events. Replays are no-ops in SQL;
 * out-of-order events are parked and replayed (B66).
 */
export async function POST(req: NextRequest) {
  const body = await req.text();
  const check = verifyWebhook(body, req.headers.get("x-relaygrid-signature"), process.env.PAYMENTS_WEBHOOK_SECRET);
  if (!check.ok) return NextResponse.json({ error: check.reason }, { status: check.reason === "missing_secret" ? 503 : 400 });
  const parsed = Event.safeParse(JSON.parse(body));
  if (!parsed.success) return NextResponse.json({ error: "invalid event" }, { status: 400 });
  const e = parsed.data;
  if (!e.intent_id && !e.payout_id) return NextResponse.json({ error: "event references neither a payment intent nor a payout" }, { status: 422 });
  try {
    // B66: every verified event is recorded once with its outcome (applied, duplicate, parked, rejected, mismatch)
    const r = await withService(null, async (q) => (await q<{ r: { status: string; state?: string; reason?: string; original_status?: string } }>(
      "select public.receive_provider_event($1) r", [JSON.stringify(e)]))[0]!.r);
    // applied / duplicate: done. parked / rejected / mismatch: recorded and owned by reconciliation, so the provider must not retry.
    return NextResponse.json({ received: true, ...r }, { status: r.status === "applied" || r.status === "duplicate" ? 200 : 202 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "rejected" }, { status: 422 });
  }
}
