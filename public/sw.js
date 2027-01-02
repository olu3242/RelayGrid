/* Ziplogistics courier service worker (B25). App shell only: the courier workspace and static assets are cached so the
 * page opens with no signal; nothing is synced from here (the page owns the IndexedDB queue). Mutations are never cached. */
const VERSION = "rg-courier-v1";
const SHELL = "/app/courier";

self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(caches.open(VERSION)); });
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});
// Sign-out: stop caching immediately (this instance may still control the page during the client-side redirect),
// drop the cache and unregister.
let disabled = false;
self.addEventListener("message", (e) => {
  if (e.data !== "clear") return;
  disabled = true;
  e.waitUntil(caches.delete(VERSION).then(() => self.registration.unregister()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (disabled || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/map/") || url.pathname === "/manifest.webmanifest" || url.pathname.startsWith("/icon")) {
    e.respondWith(caches.open(VERSION).then(async (c) => (await c.match(req)) ?? fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; })));
    return;
  }
  if (req.mode === "navigate" && url.pathname === SHELL) {
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      try {
        const r = await fetch(req);
        if (r.ok && !r.redirected && !url.searchParams.has("scan")) await c.put(SHELL, r.clone());
        return r;
      } catch {
        return (await c.match(SHELL)) ?? new Response("<h1>Offline</h1><p>Open the courier workspace once while online.</p>", { headers: { "content-type": "text/html" }, status: 503 });
      }
    })());
  }
});
