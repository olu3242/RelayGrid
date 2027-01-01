import { asUser } from "@/server/auth";
import { env } from "@/server/env";
import { signEvidenceLink } from "@/server/adapters/storage";
import { UUID } from "@/domains/orders/search";

export const dynamic = "force-dynamic";

/** B96: a proof photo by its record. The database authorizes and logs each link; it is signed fresh every time, so a page left open still works. */
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const path = UUID.test(id) ? await asUser(async (q) => {
    const [o] = await q<{ storage_path: string }>("select storage_path from public.evidence_objects where id = $1", [id]);
    if (o) await q("select public.authorize_evidence_access($1, 'link_issued')", [o.storage_path]);
    return o?.storage_path ?? null;
  }).catch((e: { code?: string }) => { if (e.code === "42501" || e.code === "22023") return null; throw e; }) : null;     // refused or purged
  return path ? new Response(null, { status: 302, headers: { location: signEvidenceLink(path, env().SESSION_SECRET, 60), "cache-control": "private, no-store" } })
    : Response.json({ error: "not found" }, { status: 404 });
}
