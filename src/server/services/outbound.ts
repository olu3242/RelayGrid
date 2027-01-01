import { composeMessage, type ClaimedMessage } from "@/domains/messages/outbound";
import { messengerFromEnv } from "../adapters/messaging";
import { ProviderError } from "../adapters/provider-http";
import { withService } from "../db";

/** B107/B108: claim, send and record are separate transactions, so no connection is held while a provider answers. */
export async function sendOutbound(messenger?: ReturnType<typeof messengerFromEnv>): Promise<{ sent: number; failed: number }> {
  const batch = await withService(null, (q) => q<{ m: ClaimedMessage[] }>("select public.claim_outbound(20) m")).then((r) => r[0]!.m);
  const out = { sent: 0, failed: 0 };
  if (!batch.length) return out;
  let senders: ReturnType<typeof messengerFromEnv> = {}, setup: string | null = null;
  try { senders = messenger ?? messengerFromEnv(); } catch (e) { setup = (e as Error).message; }
  const site = (process.env.AUTH_SITE_URL ?? "").replace(/\/+$/, "");
  const finish = (id: string, ok: boolean, provider: string | null, ref: string | null, error: string | null, retry: boolean) =>
    withService(null, (q) => q("select public.finish_outbound($1, $2, $3, $4, $5, $6)", [id, ok, provider, ref, error, retry]));
  for (const m of batch) {
    const s = senders[m.channel];
    if (!s) { await finish(m.id, false, null, null, setup ?? `no ${m.channel} provider is connected`, false); out.failed++; continue; }
    try {
      const ref = await s.send({ id: m.id, to: m.to, ...composeMessage(m, site) });
      await finish(m.id, true, s.provider, ref, null, false); out.sent++;
    } catch (e) {
      await finish(m.id, false, s.provider, null, e instanceof ProviderError ? e.message : "could not be sent", e instanceof ProviderError && e.retry); out.failed++;
    }
  }
  return out;
}
