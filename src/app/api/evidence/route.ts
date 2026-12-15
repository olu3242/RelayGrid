import { NextResponse, type NextRequest } from "next/server";
import { asUser } from "@/server/auth";
import { env } from "@/server/env";
import { storeFromEnv, verifyEvidenceLink } from "@/server/adapters/storage";

export const dynamic = "force-dynamic";

/** Private evidence download: signed, expiring link AND a signed-in caller allowed to see the order (logged in the DB). */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const key = sp.get("k") ?? "", exp = sp.get("e") ?? "", sig = sp.get("s") ?? "";
  const link = verifyEvidenceLink(key, exp, sig, env().SESSION_SECRET);
  if (link !== "ok") return NextResponse.json({ error: link === "expired" ? "link expired" : "invalid link" }, { status: link === "expired" ? 410 : 403 });
  let meta: { content_type: string; sha256: string };
  try {
    meta = await asUser(async (q) => (await q<{ m: { content_type: string; sha256: string } }>("select public.authorize_evidence_access($1, 'view') m", [key]))[0]!.m);
  } catch {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const bytes = await storeFromEnv().get(key);
  if (!bytes) return NextResponse.json({ error: "evidence bytes missing; reported for reconciliation" }, { status: 404 });
  return new NextResponse(new Uint8Array(bytes), { headers: { "content-type": meta.content_type, "cache-control": "private, no-store",
    "x-evidence-sha256": meta.sha256, "x-content-type-options": "nosniff" } });
}
