"use client";
import { useEffect, useRef, useState } from "react";

type Reader = (v: HTMLVideoElement) => Promise<string | null>;
type Detector = { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type DetectorClass = (new (o: { formats: string[] }) => Detector) & { getSupportedFormats: () => Promise<string[]> };
const EVERY_MS = 200, SAME_MS = 3000, WIDTH = 640;
const clock = () => Date.now();

/** The phone's own reader where it has one (most Android phones), otherwise ours, which reads the picture in the page. Nothing leaves the phone. */
async function reader(): Promise<Reader> {
  const Own = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (Own && (await Own.getSupportedFormats().catch(() => [] as string[])).includes("qr_code")) { const d = new Own({ formats: ["qr_code"] }); return async (v) => (await d.detect(v))[0]?.rawValue ?? null; }
  const { default: jsQR } = await import("jsqr"), canvas = document.createElement("canvas"), g = canvas.getContext("2d", { willReadFrequently: true })!;
  return async (v) => {
    const k = Math.min(1, WIDTH / v.videoWidth); canvas.width = Math.round(v.videoWidth * k); canvas.height = Math.round(v.videoHeight * k);
    g.drawImage(v, 0, 0, canvas.width, canvas.height);
    return jsQR(g.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data || null;
  };
}

export function CameraScan({ onCode }: { onCode: (text: string) => void }) {
  const video = useRef<HTMLVideoElement>(null), stop = useRef<(() => void) | null>(null), latest = useRef(onCode);
  const [on, setOn] = useState(false), [problem, setProblem] = useState("");
  useEffect(() => { latest.current = onCode; }, [onCode]);
  useEffect(() => {
    if (!("BarcodeDetector" in window)) void import("jsqr").catch(() => {});      // so it is on the phone before the signal goes
    const away = () => { if (document.hidden) stop.current?.(); };
    document.addEventListener("visibilitychange", away);
    return () => { document.removeEventListener("visibilitychange", away); stop.current?.(); };
  }, []);

  const start = async () => {
    setProblem("");
    if (!navigator.mediaDevices?.getUserMedia) { setProblem("This browser cannot use the camera here. Type the code under the picture instead."); return; }
    let running = true, stream: MediaStream | null = null;
    stop.current = () => { running = false; stream?.getTracks().forEach((t) => t.stop()); stop.current = null; setOn(false); };
    setOn(true);
    try {
      const [read, got] = await Promise.all([reader(), navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })]);
      stream = got;
      if (!running || !video.current) { got.getTracks().forEach((t) => t.stop()); return; }
      video.current.srcObject = got; await video.current.play();
      let last = "", at = 0;
      while (running) {
        const v = video.current, text = v && v.videoWidth ? await read(v).catch(() => null) : null;
        if (text && running && (text !== last || clock() - at > SAME_MS)) { last = text; latest.current(text); }
        if (text) at = clock();                                                    // one parcel held still is one scan
        await new Promise((r) => setTimeout(r, EVERY_MS));
      }
    } catch (e) {
      stop.current?.();
      setProblem((e as Error).name === "NotAllowedError" ? "The camera is blocked for this site. Allow it in the browser's settings, or type the code." : "The camera did not start. Type the code under the picture instead.");
    }
  };
  return (
    <div className="space-y-2">
      <button type="button" onClick={() => (on ? stop.current?.() : void start())} className="min-h-11 rounded-xl bg-accent px-5 font-semibold text-carbon">{on ? "Close camera" : "Scan with the camera"}</button>
      <video ref={video} hidden={!on} muted playsInline aria-label="Camera picture" className="aspect-[4/3] w-full max-w-md rounded-xl bg-cloud object-cover" />
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
    </div>
  );
}
