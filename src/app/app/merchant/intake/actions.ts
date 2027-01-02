"use server";
import { redirect } from "next/navigation";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { readOrders } from "@/server/services/intake";
import { orderPayload, quoteVisible } from "@/server/services/order-form";
import { dbErrorMessage } from "@/server/db";
import { withFlash } from "@/lib/flash";

const P = "/app/merchant/intake";
const back = (f: FormData) => `${P}?org=${encodeURIComponent(str(f, "org"))}`;

export async function read(f: FormData) {
  return act(back(f), async () => {
    const org = str(f, "org"), file = f.get("file");
    const user = await asUser(async (q, s) => {
      if (!(await myWorkspaces(q)).some((w) => w.organization_id === org && w.persona === "merchant" && w.enabled && ["owner", "admin", "dispatcher"].includes(w.role ?? ""))) throw new Error("You do not have permission to do that.");
      return s.sub;
    });
    const upload = file instanceof File && file.size > 0;
    const r = await readOrders(upload ? { file: Buffer.from(await file.arrayBuffer()) } : { text: str(f, "message") }, { user, org });
    await asUser((q) => q("select public.save_order_intake($1, $2, $3)", [org, r.source, JSON.stringify(r.items)]));
    return `${r.items.length} order${r.items.length === 1 ? "" : "s"} read. Check every field, then create.`;
  });
}

/** The person checked the form: from here on it is an ordinary order. The key makes a second press harmless. */
export async function create(f: FormData) {
  let msg: string, left = 0;
  try {
    const org = str(f, "org"), key = `intake-${str(f, "intake")}-${str(f, "index")}`;
    const id = await asUser(async (q) => (await q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [org, JSON.stringify(orderPayload(f)), key]))[0]!.id);
    left = await asUser((q) => q<{ n: number }>("select public.drop_intake_item($1, $2) n", [str(f, "intake"), Number(str(f, "index"))])).then((r) => r[0]!.n, () => 0);
    try { const qt = await quoteVisible(id); msg = qt.economically_viable ? `Order ${id.slice(0, 8)} quoted at $${(qt.price_cents / 100).toFixed(2)}. Confirm it to book.` : `Order ${id.slice(0, 8)} quoted but held: ${qt.reasons.join("; ")}`; }
    catch (e) { msg = `Order ${id.slice(0, 8)} saved as draft — not priced: ${dbErrorMessage(e)}`; }
  } catch (e) { redirect(withFlash(back(f), "error", dbErrorMessage(e))); }
  redirect(withFlash(left ? back(f) : `/app/merchant?org=${encodeURIComponent(str(f, "org"))}`, "ok", msg));
}

export async function discard(f: FormData) {
  return act(back(f), async () => { await asUser((q) => q("select public.drop_intake_item($1, $2)", [str(f, "intake"), Number(str(f, "index"))])); return "Removed."; });
}
