"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

/** B48: marks the current workspace with aria-current, kept right on client-side navigation (layouts do not re-render). */
export function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const path = usePathname();
  const active = path === href || path.startsWith(`${href}/`);
  return <Link href={href} aria-current={active ? "page" : undefined}
    className={`block whitespace-nowrap rounded-lg px-3 py-2 text-sm transition ${active ? "bg-signal/15 text-signal" : "text-cloud/70 hover:bg-cloud/5 hover:text-cloud"}`}>{children}</Link>;
}
