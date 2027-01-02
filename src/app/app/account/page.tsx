import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader } from "../../_ui/ui";
import { saveProfile } from "./actions";

export const dynamic = "force-dynamic";

export default async function Account({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q, s) => ({ email: s.email, hosted: s.mode === "supabase", verified: s.aal === "aal2",
    p: (await q<{ display_name: string | null; phone: string | null }>("select display_name, phone from public.profiles where id = $1", [s.sub]))[0] }));
  const a = "font-semibold text-signal underline-offset-4 hover:underline";
  return (
    <>
      <PageHeader title="Your account" subtitle={d.email} />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Profile" label="recorded">
          <form action={saveProfile} className="grid gap-3">
            <label>Name<input name="display_name" required maxLength={120} autoComplete="name" defaultValue={d.p?.display_name ?? ""} /></label>
            <label>Phone<input name="phone" type="tel" required maxLength={20} autoComplete="tel" defaultValue={d.p?.phone ?? ""} /></label>
            <div><Button>Save profile</Button></div>
          </form>
          <p className="mt-3 text-xs text-cloud/60">Your team and Ziplogistics see your name. To remove your phone number, ask for erasure under Privacy &amp; data.</p>
        </Card>
        {d.hosted && <Card title="Sign-in">
          <ul className="space-y-3 text-sm">
            <li><a className={a} href="/auth/password">Change your password</a></li>
            <li><a className={a} href="/auth/mfa">Two-factor verification</a> <Badge tone={d.verified ? "good" : "muted"}>{d.verified ? "verified this session" : "not verified this session"}</Badge></li>
          </ul></Card>}
      </div>
    </>
  );
}
