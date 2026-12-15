"use client";
import { useEffect, useRef, type ReactNode } from "react";

/** B48: after a form posts and redirects back, move focus to the outcome so keyboard and screen-reader users land on it. */
export function FlashFocus({ error, children, className }: { error: boolean; children: ReactNode; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: false }); }, [children]);
  return <div ref={ref} tabIndex={-1} role={error ? "alert" : "status"} data-flash={error ? "error" : "ok"} className={className}>{children}</div>;
}
