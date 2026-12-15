import { NextResponse, type NextRequest } from "next/server";
import { asUser } from "@/server/auth";
import { dbErrorMessage } from "@/server/db";
import { isoDate, toCsvSafe } from "@/domains/orders/csv-out";

export const dynamic = "force-dynamic";

type Statement = { opening_cents: number; closing_cents: number; any_simulated: boolean; lines: Record<string, unknown>[] };

/** B21 merchant statement CSV (receivables, account 1100). The database decides who may read it. */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const org = sp.get("org") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(org)) return NextResponse.json({ error: "org required" }, { status: 400 });
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const from = isoDate(sp.get("from"), `${today.slice(0, 7)}-01`), to = isoDate(sp.get("to"), today);
  try {
    const s = (await asUser((q) => q<{ s: Statement }>("select public.merchant_statement($1, $2::date, $3::date) s", [org, from, to])))[0]!.s;
    const head = `# Statement ${from} to ${to}; opening ${s.opening_cents} cents; closing ${s.closing_cents} cents${s.any_simulated ? "; SIMULATED money (no real payments)" : ""}\n`;
    const body = toCsvSafe(s.lines, ["date", "kind", "merchant_reference", "order_id", "memo", "charge_cents", "credit_cents", "balance_cents", "simulated"]);
    return new NextResponse(head + body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="statement-${from}-${to}.csv"` } });
  } catch (e) {
    return NextResponse.json({ error: dbErrorMessage(e) }, { status: 403 });
  }
}
