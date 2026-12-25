"use client";
/**
 * B25 sign-out cleanup: the courier shell cache (addresses, recipient names) and the offline queue are removed from the
 * device on sign-out. Unsynced steps are never dropped silently: the courier is warned first and can cancel.
 */
export function SignOutCleanup({ children, action }: { children: React.ReactNode; action: () => Promise<void> }) {
  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    const form = e.currentTarget;
    if (form.dataset.cleaned === "1" || typeof indexedDB === "undefined") return;
    e.preventDefault();
    const pending = await new Promise<number>((res) => {
      const r = indexedDB.open("relaygrid-courier", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("queue");
      r.onerror = () => res(0);
      r.onsuccess = () => {
        const g = r.result.transaction("queue").objectStore("queue").get("items");
        g.onsuccess = () => { res(((g.result ?? []) as { state: string }[]).filter((i) => i.state === "SYNC_PENDING" || i.state === "CONFLICT" || i.state === "SYNC_FAILED").length); r.result.close(); };
        g.onerror = () => { res(0); r.result.close(); };
      };
    });
    if (pending > 0 && !window.confirm(`${pending} offline step(s) are not confirmed by the server and will be removed from this device. Sign out anyway?`)) return;
    await new Promise<void>((res) => { const d = indexedDB.deleteDatabase("relaygrid-courier"); d.onsuccess = d.onerror = d.onblocked = () => res(); });
    navigator.serviceWorker?.controller?.postMessage("clear");
    if ("serviceWorker" in navigator) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    if ("caches" in window) for (const k of await caches.keys()) if (k.startsWith("rg-courier")) await caches.delete(k);
    form.dataset.cleaned = "1";
    form.requestSubmit();
  };
  return <form action={action} onSubmit={(e) => void onSubmit(e)} className="mt-3" data-signout>{children}</form>;
}
