"use client";
import { useRef, useState } from "react";
import { preparePhoto } from "./prepare-photo";

/** File input that swaps an oversized photo for a smaller one before its form can be submitted. */
export function PhotoInput({ label }: { label: string }) {
  const [note, setNote] = useState<string | null>(null);
  const latest = useRef(0);
  const onChange = async (input: HTMLInputElement) => {
    const run = ++latest.current, file = input.files?.[0];
    input.setCustomValidity(""); setNote(null);
    if (!file) return;
    input.setCustomValidity("Preparing the photo. Try again in a moment.");   // blocks submitting the original meanwhile
    try {
      const ready = await preparePhoto(file);
      if (run !== latest.current) return;                                     // another photo was chosen since
      if (ready !== file) { const t = new DataTransfer(); t.items.add(ready); input.files = t.files; setNote("Photo reduced for upload."); }
      input.setCustomValidity("");
    } catch (e) {
      if (run !== latest.current) return;
      const message = e instanceof Error ? e.message : "This photo could not be prepared.";
      input.setCustomValidity(message); setNote(message);
    }
  };
  return (
    <span className="flex flex-col">
      <input type="file" name="file" aria-label={label} accept="image/*" capture="environment" required onChange={(e) => void onChange(e.currentTarget)} />
      {note && <span role="status" className="text-xs text-cloud/70">{note}</span>}
    </span>
  );
}
