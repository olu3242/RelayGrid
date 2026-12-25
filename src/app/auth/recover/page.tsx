import { Button } from "../../_ui/ui";
import { AuthShell } from "../_shell";
import { requestRecovery } from "../actions";

export const dynamic = "force-dynamic";
export default async function Recover({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <AuthShell title="Reset your password" sp={await searchParams}>
      <form action={requestRecovery} className="mt-6 grid gap-3">
        <label>Email<input name="email" type="email" autoComplete="email" required /></label>
        <Button type="submit">Send reset link</Button>
      </form>
    </AuthShell>
  );
}
