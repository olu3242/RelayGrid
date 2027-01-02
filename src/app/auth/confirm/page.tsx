import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Button } from "../../_ui/ui";
import { AuthShell } from "../_shell";
import { confirmLink } from "../actions";
import { LINK, readLink } from "./link";

// Email-link landing (Supabase token_hash flow). Opening it changes nothing: mail scanners open links to check them, and the code
// works only once, so only the button spends it.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Confirm", robots: { index: false }, referrer: "same-origin" };
export default async function Confirm({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, link = readLink(sp.token_hash, sp.type);
  if (!link) redirect("/signin?error=" + encodeURIComponent("This link is not valid."));
  const t = LINK[link.type];
  return (
    <AuthShell title={t.title} sp={{}}>
      <p className="mt-4 text-sm text-cloud/70">{t.text}</p>
      <form action={confirmLink} className="mt-6 grid gap-3">
        <input type="hidden" name="token_hash" value={link.hash} /><input type="hidden" name="type" value={link.type} />
        <Button type="submit">{t.button}</Button>
      </form>
      <p className="mt-4 text-xs text-cloud/60">If you did not ask for this email, close this page.</p>
    </AuthShell>
  );
}
