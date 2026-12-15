import { NextResponse } from "next/server";
import { asUser } from "@/server/auth";
import { dbErrorMessage } from "@/server/db";

export const dynamic = "force-dynamic";

/** B43: the signed-in person's own data as JSON (recorded as a completed export request, counts only). */
export async function GET() {
  try {
    const data = await asUser(async (q) => (await q<{ d: unknown }>("select public.my_data_export() d"))[0]!.d);
    return new NextResponse(JSON.stringify(data, null, 2), { headers: {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "content-disposition": `attachment; filename="relaygrid-my-data-${new Date().toISOString().slice(0, 10)}.json"` } });
  } catch (e) {
    return NextResponse.json({ error: dbErrorMessage(e) }, { status: 403 });
  }
}
