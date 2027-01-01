import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readCheckrEvent, verifyCheckrSignature } from "@/server/adapters/checkr-test";
import { receiveTestEvent } from "@/server/services/connections";

export const dynamic = "force-dynamic";
const Event = z.object({ id: z.string().min(3).max(200), type: z.string().min(3).max(80), data: z.object({ object: z.looseObject({}) }) });

/** B112: results from the screening provider's test environment. Without a key every event is refused (503). */
export async function POST(req: NextRequest) {
  const body = await req.text(), check = verifyCheckrSignature(body, req.headers.get("x-checkr-signature"), process.env.CHECKR_TEST_API_KEY);
  if (!check.ok) return NextResponse.json({ error: check.reason }, { status: check.reason === "missing_secret" ? 503 : 400 });
  const e = Event.safeParse(JSON.parse(body));
  if (!e.success) return NextResponse.json({ error: "invalid event" }, { status: 400 });
  const r = await receiveTestEvent(readCheckrEvent(e.data as Parameters<typeof readCheckrEvent>[0]));
  return NextResponse.json(r.body, { status: r.status });
}
