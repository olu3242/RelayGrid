import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readStripeEvent, verifyStripeSignature } from "@/server/adapters/stripe-test";
import { receiveTestEvent } from "@/server/services/connections";

export const dynamic = "force-dynamic";
const Event = z.object({ id: z.string().min(3).max(200), type: z.string().min(3).max(80), livemode: z.boolean(), data: z.object({ object: z.looseObject({}) }) });

/** B111/B112: Stripe test events. Signature first; a live event is refused; without a secret every event is refused (503). */
export async function POST(req: NextRequest) {
  const body = await req.text(), check = verifyStripeSignature(body, req.headers.get("stripe-signature"), process.env.STRIPE_TEST_WEBHOOK_SECRET);
  if (!check.ok) return NextResponse.json({ error: check.reason }, { status: check.reason === "missing_secret" ? 503 : 400 });
  const e = Event.safeParse(JSON.parse(body));
  if (!e.success) return NextResponse.json({ error: "invalid event" }, { status: 400 });
  if (e.data.livemode) return NextResponse.json({ error: "live events are not accepted" }, { status: 400 });
  const r = await receiveTestEvent(readStripeEvent(e.data as Parameters<typeof readStripeEvent>[0]));
  return NextResponse.json(r.body, { status: r.status });
}
