import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { withService } from "@/server/db";
import { verifyWebhook } from "@/server/adapters/payments";

export const dynamic = "force-dynamic";

const Event = z.object({ id: z.string().min(3).max(200), type: z.string().min(3).max(80), intent_id: z.uuid().optional(), payout_id: z.uuid().optional(),
  to: z.string().max(30), amount_cents: z.number().int().positive().optional(), provider_ref: z.string().max(120).optional() });

/**
 * Provider webhook (simulated provider only). Signature is verified before anything is stored; without
 * PAYMENTS_WEBHOOK_SECRET the endpoint refuses (503) rather than accepting unsigned events. Replays are no-ops in SQL.
 */
export async function POST(req: NextRequest) {
  const body = await req.text();
  const check = verifyWebhook(body, req.headers.get("x-relaygrid-signature"), process.env.PAYMENTS_WEBHOOK_SECRET);
  if (!check.ok) return NextResponse.json({ error: check.reason }, { status: check.reason === "missing_secret" ? 503 : 400 });
  const parsed = Event.safeParse(JSON.parse(body));
  if (!parsed.success) return NextResponse.json({ error: "invalid event" }, { status: 400 });
  const e = parsed.data;
  try {
    const state = await withService(null, async (q) => {
      if (e.intent_id) return (await q<{ s: string }>("select public.apply_payment_transition($1, $2, $3, $4, $5) s",
        [e.intent_id, e.to, e.amount_cents ?? null, e.id, JSON.stringify({ provider_ref: e.provider_ref, type: e.type })]))[0]!.s;
      if (e.payout_id) return (await q<{ s: string }>("select public.apply_payout_event($1, $2, $3, $4) s", [e.payout_id, e.to, e.id, e.type]))[0]!.s;
      throw new Error("event references neither a payment intent nor a payout");
    });
    return NextResponse.json({ received: true, state });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "rejected" }, { status: 422 });
  }
}
