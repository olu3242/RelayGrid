import type { NextRequest } from "next/server";
import { twilioWebhookUrl, verifyTwilioSignature } from "@/server/adapters/messaging";
import { withService } from "@/server/db";

export const dynamic = "force-dynamic";

/** B120: replies to our texts (STOP, START) and late delivery failures. Signed by the provider; the text itself is not kept. */
export async function POST(req: NextRequest) {
  const fields = Object.fromEntries(new URLSearchParams(await req.text()));
  if (!process.env.TWILIO_AUTH_TOKEN) return new Response("not connected", { status: 503 });
  if (!verifyTwilioSignature(twilioWebhookUrl(process.env), fields, req.headers.get("x-twilio-signature"), process.env.TWILIO_AUTH_TOKEN)) return new Response("bad signature", { status: 403 });
  if (fields.MessageStatus && fields.MessageSid) await withService(null, (q) => q("select public.receive_text_status($1, $2, $3)", [fields.MessageSid, fields.MessageStatus, fields.ErrorCode ?? null]));
  else if (fields.From) await withService(null, (q) => q("select public.receive_text_reply($1, $2)", [fields.From, fields.Body ?? ""]));
  // the provider itself confirms STOP to the sender; an empty answer adds no second text
  return new Response("<Response/>", { headers: { "content-type": "text/xml" } });
}
