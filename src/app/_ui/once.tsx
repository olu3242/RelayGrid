"use client";
import { useActionState, type ReactNode } from "react";
import { CopyButton } from "./share";

/** Shows a secret once, on this page only: never in the address bar, the history or a log. */
export function ShowOnce({ action, children, button, label, note }: { action: (prev: unknown, f: FormData) => Promise<{ secret?: string; error?: string }>; children: ReactNode; button: string; label: string; note: string }) {
  const [r, run, busy] = useActionState(action, {});
  return (
    <form action={run} className="grid gap-3">
      {children}
      <div><button disabled={busy} className="rounded-lg bg-signal px-3 py-1.5 text-sm font-semibold text-carbon hover:brightness-110 disabled:opacity-60">{busy ? "One moment…" : button}</button></div>
      <div aria-live="polite">
        {r.error && <p role="alert" className="text-sm text-rose-300">{r.error}</p>}
        {r.secret && <div className="rounded-xl border border-signal/30 bg-signal/5 p-3"><p className="text-sm font-semibold">{label}</p><code className="mt-2 block text-xs break-all" data-testid="secret">{r.secret}</code>
          <div className="mt-2"><CopyButton text={r.secret} /></div><p className="mt-2 text-xs text-cloud/60">{note}</p></div>}
      </div>
    </form>
  );
}
