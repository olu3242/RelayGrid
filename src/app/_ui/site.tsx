import Link from "next/link";
import { SiteHeader } from "./site-header";

export function Logo() {
  return <Link href="/" className="zlogo" aria-label="Ziplogistics home"><svg viewBox="0 0 42 36" width="36" height="32" aria-hidden="true"><path fill="currentColor" d="M9 2H42L17 26H35L29 34H0L25 10H3Z" /><path fill="currentColor" d="M1 14H15L9 20H1ZM32 16H42V22H26Z" /></svg>Ziplogistics</Link>;
}

/** Navbar and footer of the public pages. */
export function Site({ join, joinLabel, children }: { join?: string; joinLabel?: string; children: React.ReactNode }) {
  const group = (title: string, links: [string, string][]) => <div><h2>{title}</h2><ul>{links.map(([href, name]) => <li key={name}><a href={href}>{name}</a></li>)}</ul></div>;
  return (
    <div className="zip" id="top">
      <SiteHeader join={join} joinLabel={joinLabel}><Logo /></SiteHeader>
      <main id="content" tabIndex={-1}>{children}</main>
      <footer className="zfoot"><div className="zw">
        <div><Logo /><p>Local pickup and delivery for shops in San Antonio, Texas.</p></div>
        {group("Service", [["/#how", "How it works"], ["/#proof", "Photo proof"], ["/#coverage", "Coverage"]])}
        {group("Merchants", [["/#business", "One pickup, more stops"], [join ?? "/#interest", joinLabel ?? "Join the pilot"]])}
        {group("Help", [["/#faq", "Questions"], ["/signin", "Sign in"]])}
        <small>© {new Date().getFullYear()} Ziplogistics · Pilot service</small>
      </div></footer>
    </div>
  );
}
