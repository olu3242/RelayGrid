import { signedIn } from "@/server/auth";
import { Logo } from "./logo";
import { SiteHeader } from "./site-header";

/** Navbar and footer of the public pages. Someone who is signed in gets the way back to their work instead of "Sign in". */
export async function Site({ join, joinLabel, children }: { join?: string; joinLabel?: string; children: React.ReactNode }) {
  const enter: [string, string] = (await signedIn()) ? ["/app", "Open app"] : ["/signin", "Sign in"];
  const group = (title: string, links: [string, string][]) => <div><h2>{title}</h2><ul>{links.map(([href, name]) => <li key={name}><a href={href}>{name}</a></li>)}</ul></div>;
  return (
    <div className="zip" id="top">
      <SiteHeader enter={enter} join={join} joinLabel={joinLabel}><Logo /></SiteHeader>
      <main id="content" tabIndex={-1}>{children}</main>
      <footer className="zfoot"><div className="zw">
        <div><Logo /><p>Local pickup and delivery for shops in San Antonio, Texas.</p></div>
        {group("Service", [["/#how", "How it works"], ["/#proof", "Photo proof"], ["/#coverage", "Coverage"]])}
        {group("Merchants", [["/#business", "One pickup, more stops"], [join ?? "/#interest", joinLabel ?? "Join the pilot"]])}
        {group("Help", [["/#faq", "Questions"], enter])}
        <small>© {new Date().getFullYear()} Ziplogistics · Pilot service</small>
      </div></footer>
    </div>
  );
}
