import { Button, Flash } from "../_ui/ui";
import { signIn } from "../actions";
import { env } from "@/server/env";

export const dynamic = "force-dynamic";

export default async function SignIn({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const local = env().AUTH_MODE === "local";
  return (
    <main className="grid-bg grid min-h-dvh place-items-center px-6">
      <div className="glass w-full max-w-md rounded-2xl p-8">
        <div className="font-display text-xl font-bold">Relay<span className="text-signal">Grid</span></div>
        <h1 className="font-display mt-6 text-2xl font-semibold">Sign in</h1>
        <Flash sp={sp} />
        {local ? (
          <>
            <p className="mt-2 text-sm text-amber-200/80">Local development sign-in: synthetic accounts only. Disabled outside local/CI.</p>
            <form action={signIn} className="mt-6 grid gap-3">
              <label>Email<input name="email" type="email" required placeholder="ops@relaygrid.test" /></label>
              <Button type="submit">Continue</Button>
            </form>
            <details className="mt-6 text-xs text-cloud/50"><summary className="cursor-pointer">Synthetic demo accounts</summary>
              <ul className="mt-2 space-y-1">{["hq@relaygrid.test (founder / HQ)","ops@relaygrid.test (operations)","finance@relaygrid.test","dispatch@alamo-florist.test (merchant)","customer@example.test","eve@couriers.test (courier)","owner@mission-fleet.test (fleet)"].map((e) => <li key={e}>{e}</li>)}</ul>
            </details>
          </>
        ) : (
          <p className="mt-4 text-sm text-cloud/60">Hosted authentication is not configured yet (blocked on Supabase project access).</p>
        )}
      </div>
    </main>
  );
}
