import { Button } from "../../_ui/ui";
import { cookieJar } from "@/server/auth";
import { INVITE_COOKIE } from "@/server/invite";
import { AuthShell } from "../_shell";
import { signUpHosted } from "../actions";

export const dynamic = "force-dynamic";
export default async function SignUp({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const invited = !!(await cookieJar()).get(INVITE_COOKIE);
  return (
    <AuthShell title="Create your account" sp={await searchParams}>
      {invited && <p className="mt-4 text-sm text-signal">You have an invitation. Use the email address it was sent to.</p>}
      <form action={signUpHosted} className="mt-6 grid gap-3">
        <label>Email<input name="email" type="email" autoComplete="email" required /></label>
        <label>Password (12 characters or more)<input name="password" type="password" autoComplete="new-password" minLength={12} required /></label>
        <label>Confirm password<input name="confirm" type="password" autoComplete="new-password" minLength={12} required /></label>
        <Button type="submit">Create account</Button>
      </form>
      <p className="mt-4 text-sm text-cloud/60">Already have an account? <a className="text-signal underline-offset-4 hover:underline" href="/signin">Sign in</a></p>
    </AuthShell>
  );
}
