"use server";
import { revalidatePath } from "next/cache";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { dbErrorMessage } from "@/server/db";
import { webhookSecret, webhookUrl } from "@/server/services/merchant-webhooks";

const back = (f: FormData) => `/app/connect?org=${encodeURIComponent(str(f, "org"))}`;

export async function makeKey(_prev: unknown, f: FormData): Promise<{ secret?: string; error?: string }> {
  try {
    const secret = await asUser(async (q) => (await q<{ k: string }>("select public.create_api_key($1, $2) k", [str(f, "org"), str(f, "name")]))[0]!.k);
    revalidatePath("/app/connect");
    return { secret };
  } catch (e) { return { error: dbErrorMessage(e) }; }
}
export async function endKey(f: FormData) {
  return act(back(f), async () => { await asUser((q) => q("select public.revoke_api_key($1)", [str(f, "id")])); return "Key turned off. It stops working at once."; });
}
export async function saveWebhook(f: FormData) {
  return act(back(f), async () => {
    const url = str(f, "url") ? webhookUrl(str(f, "url")) : null;
    await asUser((q) => q("select public.set_merchant_webhook($1, $2)", [str(f, "org"), url]));
    return url ? "Address saved. A test update is on its way; its result shows below within a minute." : "Address removed. Nothing more is sent.";
  });
}
/** Shows the secret that signs the updates; "new" replaces it first. Only an owner or admin of the merchant can read the connection. */
export async function showSecret(_prev: unknown, f: FormData): Promise<{ secret?: string; error?: string }> {
  try {
    const secret = await asUser(async (q) => {
      if (f.get("new") === "on") await q("select public.rotate_webhook_secret($1)", [str(f, "id")]);
      const [w] = await q<{ v: number }>("select secret_version v from public.merchant_webhooks where id = $1 and status <> 'removed' and app_private.has_org_role(organization_id, array['owner','admin'])", [str(f, "id")]);
      if (!w) throw new Error("Connection not found.");
      return webhookSecret(str(f, "id"), w.v);
    });
    return { secret };
  } catch (e) { return { error: dbErrorMessage(e) }; }
}
export async function sendAgain(f: FormData) {
  return act(back(f), async () => {
    const n = await asUser(async (q) => (await q<{ n: number }>("select public.resume_merchant_webhook($1) n", [str(f, "id")]))[0]!.n);
    return `Updates are on again.${n ? ` ${n} missed update(s) from the last week will be sent in order.` : ""}`;
  });
}
