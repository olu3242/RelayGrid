"use server";
import { redirect } from "next/navigation";
import { asUser } from "@/server/auth";
import { dbErrorMessage } from "@/server/db";
import { UUID } from "@/domains/orders/search";
import { MAX_LABEL_ORDERS } from "@/domains/labels/label";
import { withFlash } from "@/lib/flash";

/** Makes the labels that do not exist yet and opens the page that prints them. Where a person comes from decides which page. */
export async function makeLabels(f: FormData) {
  const mine = f.get("from") === "customer", base = mine ? "/app/customer" : "/app/orders", back = f.get("from") === "merchant" ? "/app/merchant" : base;
  const ids = [...new Set(f.getAll("order").map(String))].filter((x) => UUID.test(x)).slice(0, MAX_LABEL_ORDERS);
  let to: string;
  try {
    const made = ids.length ? await asUser((q) => q<{ id: string }>("select order_id::text id from public.issue_labels($1::uuid[])", [ids])) : [];
    to = made.length ? `${base}/labels?ids=${ids.filter((x) => made.some((m) => m.id === x)).join(",")}` : withFlash(back, "error", "No label can be made: the order is not confirmed yet, or it has already left.");
  } catch (e) { to = withFlash(back, "error", dbErrorMessage(e)); }
  redirect(to);
}
