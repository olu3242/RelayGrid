"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { cannotGoOn, sharePosition, stopSharing } from "./actions";

/** False until the page works: a button that does nothing yet must not look ready. */
const useReady = () => useSyncExternalStore(() => () => {}, () => true, () => false);
const button = "rounded-lg border border-cloud/25 px-3 py-2 text-sm font-semibold hover:bg-cloud/10 disabled:opacity-60";

// Sharing lives beside the page, not in it: every marked step redirects and builds the page again, and that must not end it.
type Sharing = { route: string | null; note: string };
const IDLE: Sharing = { route: null, note: "" }, LEFT_AFTER_MS = 5_000;
let sharing = IDLE, watch: number | null = null, sent = 0, leaving: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const say = (next: Sharing) => { sharing = next; listeners.forEach((l) => l()); };
const listen = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const end = (note = "") => { if (watch !== null) navigator.geolocation.clearWatch(watch); watch = null; say({ route: null, note }); };
function start(route: string) {
  if (!("geolocation" in navigator)) { end("This phone does not give a location."); return; }
  end(); sent = 0; say({ route, note: "Waiting for your location…" });
  const mine = watch = navigator.geolocation.watchPosition(async (p) => {
    if (Date.now() - sent < 45_000) return;
    sent = Date.now();
    const r = await sharePosition(route, p.coords.latitude, p.coords.longitude).catch(() => null);
    if (watch !== mine) return;                                                              // turned off while this was on its way
    if (!r) { sent = 0; say({ route, note: "No connection. We try again with your next position." }); return; }
    if (r.ok) say({ route, note: "Shared with operations. Arrival times follow you." }); else end("Sharing stopped. The route may have ended.");
  }, () => { if (watch === mine) end("No location. Allow it in your browser to share."); }, { enableHighAccuracy: true, maximumAge: 30_000, timeout: 30_000 });
}

/** B129: off until the courier turns it on, for this route only. Leaving the page, turning it off or finishing the route ends it. */
export function ShareLocation({ route, shared }: { route: string; shared: boolean }) {
  const ready = useReady(), now = useSyncExternalStore(listen, () => sharing, () => IDLE), on = now.route === route, note = now.route === null || on ? now.note : "", [before, setBefore] = useState(shared);
  useEffect(() => {
    if (sharing.route === route) clearTimeout(leaving);
    return () => { if (sharing.route === route) leaving = setTimeout(() => end(), LEFT_AFTER_MS); };                        // a rebuilt page is back at once; a page that was left is not
  }, [route]);
  const stop = async () => { end(); setBefore(false); await stopSharing().then(() => end("Sharing is off. Your last location was deleted."), () => { setBefore(true); end("Could not delete your last location. Try again."); }); };
  return <div className="min-w-0 text-sm">
    <div className="flex flex-wrap items-center gap-2"><button type="button" disabled={!ready} className={button} aria-pressed={on} onClick={on || before ? stop : () => start(route)}>{on || before ? "Stop sharing my location" : "Share my location"}</button>
      <span role="status" className="text-soft">{note}</span></div>
    <p className="mt-1 text-xs text-quiet">Your choice, for this route only. Only operations sees it, to about 100 metres. We keep only the newest spot and delete it when the route ends.</p></div>;
}

/** B132: the courier cannot go on. The place is where the phone is, if the courier allows it, or the last stop. */
export function CannotGoOn({ route }: { route: string }) {
  const ready = useReady(), [at, setAt] = useState<{ lat: number; lng: number } | null>(null), [note, setNote] = useState("");
  const find = () => { setNote("Looking…"); navigator.geolocation?.getCurrentPosition((p) => { setAt({ lat: p.coords.latitude, lng: p.coords.longitude }); setNote("We have your place."); }, () => setNote("No location. The other courier will come to your last stop."), { timeout: 15_000, maximumAge: 60_000 }); };
  return <details className="rounded-xl border border-cloud/15 p-3 text-sm"><summary className="cursor-pointer font-semibold">I cannot finish this route</summary>
    <form action={cannotGoOn} className="mt-3 grid gap-3">
      <input type="hidden" name="route" value={route} /><input type="hidden" name="lat" value={at?.lat ?? ""} /><input type="hidden" name="lng" value={at?.lng ?? ""} />
      <label>What happened<input name="reason" required minLength={3} maxLength={500} placeholder="Flat tyre, feeling ill…" /></label>
      <div className="flex flex-wrap items-center gap-2"><button type="button" disabled={!ready} className={button} onClick={find}>Use where I am now</button><span role="status" className="text-soft">{note || "Without it, the other courier comes to your last stop."}</span></div>
      <p className="text-xs text-soft">Another courier comes for the parcels you have. You are paid for what you delivered and carried, and never less than the hourly minimum for your time. It does not count against you.</p>
      <div><button className="rounded-lg border border-red-400/40 px-3 py-2 text-sm font-semibold text-red-200 hover:bg-red-400/10">Stop my route</button></div>
    </form></details>;
}
