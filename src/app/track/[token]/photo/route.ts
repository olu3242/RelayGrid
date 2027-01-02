import { storeFromEnv } from "@/server/adapters/storage";
import { withService } from "@/server/db";
import { clientAddress, hit, requestHeaders } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

/** The photo taken at the door, for whoever holds the tracking link. The database decides (link valid, delivered, switch on) and logs each view. */
export async function GET(_: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params, none = () => Response.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } });
  if (!/^[0-9a-f]{48}$/.test(token)) return none();
  if (!(await hit("tracking_ip", clientAddress(await requestHeaders()))).allowed) return Response.json({ error: "too many requests" }, { status: 429 });
  const p = (await withService(null, (q) => q<{ p: { path: string; content_type: string } | null }>("select public.tracking_photo($1) p", [token])))[0]?.p;
  const bytes = p && await storeFromEnv().get(p.path);
  return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-type": p.content_type, "cache-control": "private, no-store", "x-content-type-options": "nosniff" } }) : none();
}
