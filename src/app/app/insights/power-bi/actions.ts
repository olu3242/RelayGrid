"use server";
import { revalidatePath } from "next/cache";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { dbErrorMessage } from "@/server/db";

const HERE = "/app/insights/power-bi";
export async function makeReportKey(_prev: unknown, f: FormData): Promise<{ secret?: string; error?: string }> {
  try {
    const secret = await asUser(async (q) => (await q<{ k: string }>("select public.create_report_key($1) k", [str(f, "name")]))[0]!.k);
    revalidatePath(HERE);
    return { secret };
  } catch (e) { return { error: dbErrorMessage(e) }; }
}
export async function endReportKey(f: FormData) {
  return act(HERE, async () => { await asUser((q) => q("select public.revoke_report_key($1)", [str(f, "id")])); return "Key turned off. Power BI cannot refresh with it any more."; });
}
