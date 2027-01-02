"use client";
import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

/** A pressed button shows that its form is being sent, so nobody wonders whether the click counted. */
export function Button({ children, variant = "primary", ...p }: { children: ReactNode; variant?: "primary" | "ghost" | "danger" } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { pending } = useFormStatus(), busy = pending && p.type !== "button";
  const v = { primary: "bg-accent text-carbon hover:brightness-110", ghost: "border border-cloud/20 text-cloud hover:bg-cloud/10", danger: "border border-rose-400/40 text-rose-300 hover:bg-rose-500/10" }[variant];
  return <button {...p} aria-busy={busy || undefined} className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${v} ${busy ? "busy" : ""} ${p.className ?? ""}`}>{children}</button>;
}
