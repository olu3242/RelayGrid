import { NextResponse, type NextRequest } from "next/server";
import { asUser } from "@/server/auth";
import { requirePlatformRole } from "@/server/guards";
import { isoDate, toCsvSafe } from "@/domains/orders/csv-out";

export const dynamic = "force-dynamic";

/** B21 accounting export: double-entry journal lines (QuickBooks/Xero import shape) for owner/admin/finance. */
export async function GET(req: NextRequest) {
  await requirePlatformRole(["owner", "admin", "finance"]);
  const sp = req.nextUrl.searchParams;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const from = isoDate(sp.get("from"), `${today.slice(0, 7)}-01`), to = isoDate(sp.get("to"), today);
  const rows = await asUser((q) => q<Record<string, unknown>>("select * from public.export_journal($1::date, $2::date)", [from, to]));
  const dr = rows.reduce((s, r) => s + Number(r.debit_cents), 0), cr = rows.reduce((s, r) => s + Number(r.credit_cents), 0);
  const head = `# Journal ${from} to ${to}; ${rows.length} lines; debits ${dr} = credits ${cr}${rows.some((r) => r.simulated) ? "; includes SIMULATED entries" : ""}\n`;
  const body = toCsvSafe(rows, ["entry_date", "entry_id", "entry_kind", "account_code", "account_name", "debit_cents", "credit_cents", "memo", "reference", "simulated"]);
  return new NextResponse(head + body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="journal-${from}-${to}.csv"` } });
}
