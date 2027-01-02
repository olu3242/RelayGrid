import type { ReactNode } from "react";
import { Flash } from "../_ui/ui";
import { env } from "@/server/env";

export function AuthShell({ title, sp, children }: { title: string; sp: Record<string, string | string[] | undefined>; children: ReactNode }) {
  const hosted = env().AUTH_MODE === "supabase";
  return (
    <main className="grid-bg grid min-h-dvh place-items-center px-6">
      <div className="glass w-full max-w-md rounded-2xl p-8">
        <div className="font-display text-xl font-bold">Zip<span className="text-signal">logistics</span></div>
        <h1 className="font-display mt-6 text-2xl font-semibold">{title}</h1>
        <Flash sp={sp} />
        {hosted ? children : <p className="mt-4 text-sm text-cloud/60">This step belongs to hosted authentication, which is not enabled in this environment (AUTH_MODE=local).</p>}
      </div>
    </main>
  );
}
