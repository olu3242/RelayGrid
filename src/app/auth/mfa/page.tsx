import { Button } from "../../_ui/ui";
import { AuthShell } from "../_shell";
import { startMfaEnrollment, verifyMfa } from "../actions";
import { readPendingFactor } from "../pending";
import { cookieJar, hostedIdentity, requireSession } from "@/server/auth";
import { env } from "@/server/env";
import { qrCode, totpUri } from "@/lib/qr";

function Qr({ text }: { text: string }) {
  const { size, path } = qrCode(text);
  return <svg role="img" aria-label="QR code for your authenticator app" viewBox={`-4 -4 ${size + 8} ${size + 8}`} className="mx-auto h-52 w-52 rounded-lg bg-white" shapeRendering="crispEdges"><path d={path} fill="#000" /></svg>;
}

export const dynamic = "force-dynamic";
export default async function Mfa({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, pending = await readPendingFactor();
  let factor = pending?.id ?? null, unknown = false, email = "";
  if (env().AUTH_MODE === "supabase") {
    email = (await requireSession("/auth/mfa")).email;
    // unknown is not "none": offering a new enrollment because the provider was down would lock the person out of their own factor
    if (!factor) try { factor = await hostedIdentity().verifiedFactor(await cookieJar()); } catch { unknown = true; }
  }
  return (
    <AuthShell title="Two-factor authentication" sp={sp}>
      <p className="mt-2 text-sm text-quiet">Operations, finance and HQ actions require a verified second factor (aal2).</p>
      {unknown ? <p role="alert" className="mt-6 text-sm text-amber-200/80">Your authenticator status could not be read. Reload the page, or sign in again.</p> : !factor ? (
        <form action={startMfaEnrollment} className="mt-6"><Button type="submit">Set up an authenticator app</Button></form>
      ) : (
        <>
          {pending && (
            <div className="mt-6 grid gap-2 text-sm">
              <p>Scan this with an authenticator app, such as Google Authenticator or 1Password. Then type the code it shows.</p>
              <Qr text={totpUri(pending.secret, email)} />
              <p className="text-quiet">Or enter this key: <code className="break-all">{pending.secret}</code></p>
            </div>)}
          <form action={verifyMfa} className="mt-6 grid gap-3">
            <input type="hidden" name="factor_id" value={factor} />
            <label>6-digit code<input name="code" inputMode="numeric" pattern="\d{6}" autoComplete="one-time-code" required /></label>
            <Button type="submit">Verify</Button>
          </form>
          {pending && <form action={startMfaEnrollment} className="mt-3"><Button type="submit" variant="ghost">Start again with a new code</Button></form>}
        </>
      )}
    </AuthShell>
  );
}
