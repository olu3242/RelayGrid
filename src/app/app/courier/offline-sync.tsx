"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MAX_SYNC_BYTES } from "@/domains/evidence/photo";
import { preparePhoto } from "./prepare-photo";
import { readLabel, labelText, STAGE_WORD, stageOf, type LabelStage } from "@/domains/labels/label";
import { StopPicture, StopTag } from "../../_ui/stop-picture";
import { scanLabel } from "./actions";
import { CameraScan } from "./camera-scan";
import { aggregateState, applyResults, due, enqueue, nextBatch, prune, retryNow, transportFailed, type CourierEvent, type QueueItem, type SyncState } from "@/domains/offline/queue";

/**
 * B25 offline-ready courier controls. Every action is written to IndexedDB first (with a device-generated
 * client_event_id and capture time), then replayed to /api/courier/sync whenever the device is online.
 * The same path is used online and offline, so there is exactly one idempotent write path.
 */
export interface RouteLabel { orderId: string; fingerprint: string; packages: number; pickup: number[]; dropoff: number[] }
type Said = { tone: "good" | "bad" | "info"; stage?: LabelStage; title: string; detail?: string };
const SAID = { good: "border-signal/40 bg-signal/10 text-signal", bad: "border-bad/50 bg-bad/10 text-bad", info: "border-info/40 bg-info/10 text-info" };
export interface OfflineStop { orderId: string; seq: number; kind: string; status: string; address: string; note?: string }

const DB = "relaygrid-courier", STORE = "queue", KEY = "items";
const NEXT: Record<string, string> = { assigned: "arrived_pickup", arrived_pickup: "picked_up", picked_up: "in_transit", in_transit: "arrived_dropoff", arrived_dropoff: "delivered" };
const TONE: Record<SyncState, string> = { ONLINE: "text-soft ring-cloud/20", OFFLINE: "text-warn ring-warn/40", SYNC_PENDING: "text-warn ring-warn/40",
  SYNCING: "text-info ring-info/40", SYNC_FAILED: "text-bad ring-bad/50", CONFLICT: "text-bad ring-bad/50", SYNCED: "text-signal ring-signal/40" };

/** Reads the queue or, with `change`, replaces it in the same transaction, so two quick taps cannot overwrite each other. Resolves once the device has stored it. */
function stored(change?: (q: QueueItem[]) => QueueItem[]): Promise<QueueItem[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, change ? "readwrite" : "readonly"), s = tx.objectStore(STORE), r = s.get(KEY);
      let q: QueueItem[] = [];
      r.onsuccess = () => { q = r.result ?? []; if (change) { q = change(q); s.put(q, KEY); } };
      tx.oncomplete = () => { open.result.close(); resolve(q); };
      tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}

/** Capture time is the moment the courier acted on the device, taken before the queue is opened. */
function enqueueNow(event: CourierEvent) { const id = crypto.randomUUID(), at = Date.now(); return stored((q) => enqueue(q, event, id, at)); }

async function sha256Hex(buf: BufferSource) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toBase64(buf: ArrayBuffer) {
  let s = ""; const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function OfflineSync({ stops, labels = [], required = false, code = "" }: { stops: OfflineStop[]; labels?: RouteLabel[]; required?: boolean; code?: string }) {
  const router = useRouter();
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [online, setOnline] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const busy = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const sync = useCallback(async (force = false) => {
    if (busy.current || !navigator.onLine) return;
    busy.current = true; setSyncing(true);
    try {
      let q = await stored();
      if (force) q = retryNow(q, Date.now());
      const { send, queue: q2 } = due(q, Date.now()); q = q2;
      if (send.length) {
        const batch = nextBatch(send, MAX_SYNC_BYTES), ids = batch.map((i) => i.clientEventId);
        try {
          const res = await fetch("/api/courier/sync", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ events: batch.map((i) => ({ clientEventId: i.clientEventId, capturedAt: i.capturedAt, ...i.event })) }) });
          if (!res.ok) throw new Error(`sync HTTP ${res.status}`);
          const body = (await res.json()) as { results: Parameters<typeof applyResults>[1] };
          q = applyResults(q, body.results, Date.now());
          if (body.results.some((r) => r.status === "applied")) router.refresh();
        } catch (e) {
          q = transportFailed(q, ids, Date.now(), e instanceof Error ? e.message : "network error");
        }
      }
      // merge with anything enqueued while the request was in flight
      const done = new Map(q.map((x) => [x.clientEventId, x]));
      const at = Date.now(), merged = await stored((now) => prune(now.map((c) => done.get(c.clientEventId) ?? c), at));
      setQueue(merged);
      // retry backed-off items when they fall due (transport hiccup right after reconnect), not only on the 15 s tick
      const nextDue = Math.min(...merged.filter((i) => i.state === "SYNC_PENDING").map((i) => i.nextAttemptAt));
      clearTimeout(timer.current);
      if (Number.isFinite(nextDue)) timer.current = setTimeout(() => void syncRef.current(), Math.max(250, nextDue - Date.now()));
    } finally { busy.current = false; setSyncing(false); }
  }, [router]);
  const syncRef = useRef(sync);
  useEffect(() => { syncRef.current = sync; }, [sync]);

  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    void stored().then(setQueue);
    const up = () => { setOnline(navigator.onLine); if (navigator.onLine) void sync(true); };
    up();
    window.addEventListener("online", up); window.addEventListener("offline", up);
    const t = setInterval(() => void sync(), 15_000);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", up); clearInterval(t); clearTimeout(timer.current); };
  }, [sync]);

  const add = async (event: CourierEvent) => {
    try { setQueue(await enqueueNow(event)); }                                   // shown as saved only once it is
    catch { alert("This phone could not save the step. Free some space, then try again."); return false; }
    void sync(); return true;
  };
  const onPhoto = async (orderId: string, kind: "pickup_photo" | "delivery_photo" | "failed_attempt_photo", file: File | undefined) => {
    if (!file) return;
    let ready: File;
    try { ready = await preparePhoto(file); } catch (e) { alert(e instanceof Error ? e.message : "This photo could not be prepared."); return; }
    const buf = await ready.arrayBuffer();
    await add({ type: "custody", orderId, kind, photo: { base64: toBase64(buf), contentType: ready.type, sha256: await sha256Hex(buf) } });
  };

  /** Parcels scanned at this end: what the server knows, plus what this phone still has to send. */
  const scanned = (l: RouteLabel, stage: LabelStage, q: QueueItem[]) => new Set([...l[stage], ...q.flatMap((i) =>
    i.event.type === "label_scan" && i.event.orderId === l.orderId && i.event.stage === stage && i.state !== "SYNC_FAILED" ? [readLabel(i.event.label)!.package] : [])]);

  const onCode = async (text: string) => {
    const l = readLabel(text);
    if (!l) { setSaid({ tone: "bad", title: "This is not one of our labels" }); return; }
    const print = await sha256Hex(new TextEncoder().encode(l.code)), mine = labels.find((x) => x.fingerprint === print), label = labelText(l.code, l.package);
    if (!mine) {
      const no = { tone: "bad" as const, title: "Not on your route", detail: "Leave this parcel where it is." };
      if (!navigator.onLine) { setSaid({ ...no, detail: `${no.detail} If the label was made a moment ago, scan it again when you have signal.` }); return; }
      try {                                                                        // the label may be newer than this page
        const res = await fetch("/api/courier/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ events: [{ type: "label_scan", orderId: "", label, clientEventId: `off-${crypto.randomUUID()}`, capturedAt: new Date().toISOString() }] }) });
        const r = ((await res.json()) as { results?: { status: string; message?: string }[] }).results?.[0];
        if (r?.status === "applied") { setSaid({ tone: "good", title: "Scanned" }); router.refresh(); } else setSaid({ ...no, detail: r?.message ?? no.detail });
      } catch { setSaid({ tone: "bad", title: "No answer", detail: "Scan it again in a moment." }); }
      return;
    }
    const stop = stops.find((s) => s.orderId === mine.orderId), q = await stored(), stage = stop && stageOf(statusOf(stop, q)), at = stops.find((s) => s.orderId === mine.orderId && s.kind === stage);
    if (!stage || !at) { setSaid({ tone: "info", title: "Nothing to scan for this parcel now" }); return; }
    if (l.package > mine.packages) { setSaid({ tone: "bad", title: "This label is out of date", detail: "Ask for a new one." }); return; }
    const before = scanned(mine, stage, q), fresh = !before.has(l.package), n = before.size + (fresh ? 1 : 0);
    if (fresh) { navigator.vibrate?.(80); if (!(await add({ type: "label_scan", orderId: mine.orderId, label, stage }))) return; }
    setSaid({ tone: fresh ? "good" : "info", stage, title: `${STAGE_WORD[stage]}: ${fresh ? "right parcel" : "already scanned"}`, detail: `${at.address} · ${n} of ${mine.packages} scanned` });
  };

  const state = aggregateState(online, queue, syncing);
  const pending = queue.filter((i) => i.state === "SYNC_PENDING").length;
  // Locally recorded (unconfirmed) steps are shown ahead of the server status; a conflicted or failed step is not.
  const statusOf = (s: OfflineStop, q = queue) => {
    const local = q.filter((i) => i.event.type === "transition" && i.event.orderId === s.orderId && i.state === "SYNC_PENDING");
    const last = local.at(-1)?.event;
    return last?.type === "transition" ? last.to : s.status;
  };

  return (
    <section aria-label="Offline-ready controls" className="glass rounded-2xl border border-cloud/10 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold">Offline-ready controls</h2>
        <div className="flex items-center gap-2 text-xs">
          <span data-sync-state={state} role="status" aria-live="polite" className={`rounded-full px-2 py-0.5 font-semibold ring-1 ${TONE[state]}`}>{state.replace("_", " ")}</span>
          <span data-pending={pending} className="text-quiet">{pending} queued</span>
          <button type="button" onClick={() => void sync(true)} disabled={!online} className="rounded-lg border border-cloud/20 px-2 py-1 font-semibold hover:bg-cloud/10 disabled:opacity-40">Sync now</button>
        </div>
      </div>
      <p className="mt-1 text-xs text-quiet">Works without signal: each step is saved on this device with its capture time and sent automatically when you reconnect (accepted for 72 h).</p>
      {(labels.length > 0 || code) && <div className="mt-4 grid gap-3 rounded-xl border border-cloud/15 p-4" data-scan>
        <h3 className="font-semibold">Scan a parcel</h3>
        <p className="text-sm text-soft">Scan the label when you take the parcel, and again when you hand it over. We tell you which of the two it is and whether the parcel is yours.</p>
        <CameraScan onCode={(t) => void onCode(t)} />
        <form action={scanLabel} onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void onCode(String(new FormData(f).get("label") ?? "")).then(() => f.reset()); }} className="flex max-w-md items-end gap-2">
          <label className="flex-1">Or type the code<input name="label" required defaultValue={code} autoComplete="off" autoCapitalize="characters" placeholder="ZL…-1" /></label>
          <button className="min-h-11 rounded-xl border border-cloud/25 px-4 font-semibold hover:bg-cloud/5">Check</button>
        </form>
        <div role="status" aria-live="assertive">{said && <div data-scan-result={said.tone} className={`flex items-center gap-4 rounded-xl border-2 p-4 ${SAID[said.tone]}`}>
          {said.stage && <StopPicture kind={said.stage} className="size-16" />}<div><p className="text-lg font-semibold">{said.title}</p>{said.detail && <p className="text-sm text-cloud">{said.detail}</p>}</div></div>}</div>
      </div>}
      {stops.length === 0 ? <p className="mt-3 text-sm text-quiet">No active stops.</p> : (
        <ul className="mt-3 space-y-2">
          {stops.map((s) => {
            const st = statusOf(s), nx = NEXT[st], lab = labels.find((l) => l.orderId === s.orderId), got = lab ? scanned(lab, s.kind as LabelStage, queue).size : 0;
            const canStep = nx && ((s.kind === "pickup" && ["assigned", "arrived_pickup"].includes(st)) || (s.kind === "dropoff" && ["picked_up", "in_transit", "arrived_dropoff"].includes(st)));
            return (
              <li key={`${s.orderId}-${s.seq}`} data-offline-stop={`${s.kind}-${s.orderId}`} className="flex flex-wrap items-center gap-2 rounded-xl border border-cloud/10 p-2 text-sm">
                <span className="flex w-40 items-center gap-2 text-quiet">#{s.seq} <StopTag kind={s.kind === "pickup" ? "pickup" : "dropoff"} /></span>
                <span className="min-w-40 flex-1">{s.address}{s.note && <span className="block text-xs text-quiet">{s.note}</span>}</span>
                <span className="text-xs text-quiet" data-confirmed={st === s.status}>{st.replaceAll("_", " ")}{st !== s.status && <em className="ml-1 not-italic text-warn">on device · not yet confirmed</em>}</span>
                {lab && stageOf(st) === s.kind && <span className="text-xs text-soft" data-scanned>{got} of {lab.packages} scanned</span>}
                {lab && required && stageOf(st) === s.kind && got < lab.packages && <button type="button" className="rounded-lg border border-cloud/20 px-2 py-1 text-xs" onClick={() => void add({ type: "custody", orderId: s.orderId, kind: "label_problem", stage: s.kind as LabelStage })}>Label cannot be read</button>}
                {canStep && <button type="button" className="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-carbon" onClick={() => void add({ type: "transition", orderId: s.orderId, from: st, to: nx })}>{nx.replaceAll("_", " ")} (offline-safe)</button>}
                {s.kind === "pickup" && st === "arrived_pickup" && (
                  <label className="text-xs">Queue pickup photo<input type="file" aria-label="Offline pickup photo" accept="image/*" capture="environment" onChange={(e) => void onPhoto(s.orderId, "pickup_photo", e.target.files?.[0])} /></label>)}
                {s.kind === "pickup" && st === "arrived_pickup" && (
                  <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void add({ type: "custody", orderId: s.orderId, kind: "pickup_scan", barcode: String(f.get("barcode") ?? "") }); e.currentTarget.reset(); }}>
                    <input name="barcode" aria-label="Offline scan reference" placeholder="scan ref" required className="w-28" />
                    <button className="rounded-lg border border-cloud/20 px-2 py-1 text-xs">Queue ref</button>
                  </form>)}
                {s.kind === "dropoff" && st === "arrived_dropoff" && (
                  <label className="text-xs">Queue photo<input type="file" aria-label="Offline delivery photo" accept="image/*" capture="environment" onChange={(e) => void onPhoto(s.orderId, "delivery_photo", e.target.files?.[0])} /></label>)}
              </li>
            );
          })}
        </ul>
      )}
      {queue.length > 0 && (
        <ol className="mt-3 space-y-1 text-xs" aria-label="Sync queue">
          {queue.map((i) => (
            <li key={i.clientEventId} data-queue-item={i.state} className="flex gap-2 text-soft">
              <span className="font-mono">{i.state}</span>
              <span>{i.event.type === "transition" ? `${i.event.from} → ${i.event.to}` : i.event.type === "label_scan" ? `${STAGE_WORD[i.event.stage].toLowerCase()} scan` : i.event.kind.replaceAll("_", " ")}</span>
              <span className="text-quiet">{new Date(i.capturedAt).toLocaleTimeString()}</span>
              {i.message && <span className="text-bad">{i.message}</span>}
            </li>))}
        </ol>)}
    </section>
  );
}
