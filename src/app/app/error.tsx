"use client";

export default function WorkspaceError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="glass mx-auto mt-16 max-w-lg rounded-2xl p-8">
      <h1 className="font-display text-2xl font-semibold">This workspace is not available to you</h1>
      <p className="mt-2 text-sm text-cloud/60">Your role does not include access here, or the request failed. Nothing was changed.</p>
      {error.digest && <p className="mt-2 font-mono text-xs text-cloud/40">ref {error.digest}</p>}
      <button onClick={reset} className="mt-6 rounded-lg border border-cloud/20 px-3 py-1.5 text-sm">Try again</button>
      <a href="/app" className="ml-2 text-sm text-signal">Go to my workspace</a>
    </div>
  );
}
