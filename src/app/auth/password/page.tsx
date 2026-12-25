import { Button } from "../../_ui/ui";
import { AuthShell } from "../_shell";
import { setNewPassword } from "../actions";

export const dynamic = "force-dynamic";
export default async function NewPassword({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <AuthShell title="Choose a password" sp={await searchParams}>
      <form action={setNewPassword} className="mt-6 grid gap-3">
        <label>New password<input name="password" type="password" autoComplete="new-password" minLength={12} required /></label>
        <label>Confirm password<input name="confirm" type="password" autoComplete="new-password" minLength={12} required /></label>
        <Button type="submit">Save password</Button>
      </form>
    </AuthShell>
  );
}
