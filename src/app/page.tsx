import PilotMenu from "./_ui/landing-menu";
import { Flash, Button } from "./_ui/ui";
import { checkCoverage, submitInterest } from "./actions";
import Gallery from "./_ui/landing-gallery";
import { withAnon } from "@/server/db";

export const metadata={title:{absolute:"Ziplogistics — San Antonio local delivery"},description:"Schedule local pickup and delivery for your San Antonio business. Check your ZIP and request a pilot conversation."};
function Logo(){return <a href="#top" className="zlogo" aria-label="Ziplogistics home"><svg viewBox="0 0 42 36" width="40" height="36" aria-hidden="true"><path fill="currentColor" d="M9 2H42L17 26H35L29 34H0L25 10H3Z"/><path fill="currentColor" d="M1 14H15L9 20H1ZM32 16H42V22H26Z"/></svg>Ziplogistics</a>}
function Links(){return <><a href="#how">How it works</a><a href="#business">For merchants</a><a href="#coverage">Coverage</a><a href="#faq">FAQ</a></>}

export default async function Landing({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const signup = (await withAnon((q) => q<{ o: boolean }>("select public.signup_open() o")).catch(() => []))[0]?.o ?? false;   // B133
  const join = signup ? "/apply" : "#interest", access = "Sign in ↗";
  return (
    <main className="zip" id="top">
    <header><nav className="zw"><Logo/><div className="zlinks"><Links/></div><a href="/signin" className="zsignin">{access}</a>
    <PilotMenu><Links/><a href="/signin">{access}</a></PilotMenu></nav></header>
    <div className="zw zhero"><div className="rise">
    <div className="zk"><i/> San Antonio, TX · Merchant pilot</div>
    <h1>Local delivery,<br/><em>on your terms.</em></h1>
    <p>We pick up from your shop and deliver to your customers across San Antonio. Schedule a regular route or arrange a same-day pickup.</p>
    <div className="zct"><a href={join}>{signup ? "Apply as a merchant" : "Join the merchant pilot"}</a><a href="#coverage">Check your ZIP</a></div>
    </div><Gallery/></div>
    <section className="zlight" id="how"><div className="zw">
    <div className="zk">How it works</div><h2>From your counter to their door.</h2>
    <div className="zcards">{[
    ["M3 6h18v15H3zM7 3v6M17 3v6M3 11h18","Schedule a pickup","Set a collection window that fits your prep time. Repeat it for standing orders."],
    ["M6 8a3 3 0 1 0 0-6 3 3 0 1 0 0 6M18 22a3 3 0 1 0 0-6 3 3 0 1 0 0 6M9 5h8a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h8","Follow the route","Your courier collects the packed order. Customers can follow delivery updates through a tracking link."],
    ["M21 12a9 9 0 1 1-9-9M8 11l4 4L22 4","Confirm the handoff","Check delivery photos or request a recipient PIN for orders that need an extra check."]].map(([path,title,copy],i)=><article key={title}><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d={path}/></svg><small>0{i+1}</small><h3>{title}</h3><p>{copy}</p></article>)}</div></div></section>
    <section className="zw zcity" id="business"><div role="img" aria-label="San Antonio skyline at golden hour"/><div><div className="zk">For merchants</div><h2>One pickup. Multiple stops.</h2><p>Have several orders heading the same way? We group compatible deliveries into a single route. Couriers see the pay, mileage and estimated time before accepting.</p><a href="#interest">Talk about your route ↗</a></div></section>
    <section className="mx-auto grid max-w-6xl gap-6 px-6 py-16 md:grid-cols-2">
        <div id="coverage" className="glass rounded-2xl p-6">
          <h2 className="font-display text-2xl font-semibold">Do we deliver to you?</h2>
          <p className="mt-1 text-sm text-cloud/60">Enter a five-digit ZIP code to check the pilot area.</p>
          {(sp.zip !== undefined) && <div className="mt-4"><Flash sp={sp} /></div>}
          <form action={checkCoverage} className="mt-4 flex gap-2">
            <input name="postal_code" required maxLength={5} inputMode="numeric" pattern="\d{5}" placeholder="78210" aria-label="ZIP code" defaultValue={typeof sp.zip === "string" ? sp.zip : ""} />
            <Button type="submit">Check</Button>
          </form>
        </div>
        <div id="interest" className="glass rounded-2xl p-6">
          <h2 className="font-display text-2xl font-semibold">Merchant pilot interest</h2>
          <p className="mt-1 text-sm text-cloud/60">We onboard a small number of anchor merchants personally.</p>
          {sp.zip === undefined && <div className="mt-4"><Flash sp={sp} /></div>}
          <form action={submitInterest} className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="sm:col-span-2">Business name<input name="business_name" required minLength={2} /></label>
            <label>Your name<input name="contact_name" /></label>
            <label>Email<input name="contact_email" type="email" required /></label>
            <label>Phone<input name="contact_phone" /></label>
            <label>ZIP<input name="postal_code" pattern="\d{5}" /></label>
            <label>Category<select name="category" defaultValue=""><option value="">Choose…</option>{["florist","bakery","restaurant","pharmacy","retail","medical","legal","other"].map((c) => <option key={c}>{c}</option>)}</select></label>
            <label>Est. deliveries / day<input name="est_daily_orders" type="number" min={0} max={10000} /></label>
            <label className="sm:col-span-2">Anything we should know?<textarea name="message" rows={3} maxLength={2000} /></label>
            <label className="flex-row! items-start gap-2 sm:col-span-2"><input type="checkbox" name="consent" required className="mt-1 w-auto!" /> I agree to be contacted about the Ziplogistics pilot. No marketing lists.</label>
            <div className="sm:col-span-2"><Button type="submit">Request a pilot conversation</Button></div>
          </form>
        </div>
      </section>
      <section className="zlight" id="faq"><div className="zw zfaq"><h2>Common questions</h2><div>{[
    ["Where is the pilot available?","We’re starting in selected San Antonio ZIP codes. Use the coverage checker above to check your area."],
    ["Do couriers shop for my items?","The merchant pilot focuses on pickup and delivery. Please pack and label each order before your pickup window."],
    ["How much does delivery cost?","Pricing depends on distance, timing and stop count. Share your typical delivery volume so we can review your route and quote it before you commit."],
    ["Can I schedule recurring pickups?","Yes. Include your preferred days and pickup windows in the merchant interest form."],
    ["Does joining the pilot book a delivery?","No. The form requests a conversation about your business. We confirm coverage and timing with you before scheduling."]].map(([q,a])=><details key={q}><summary>{q}</summary><p>{a}</p></details>)}</div></div></section>
    <footer className="zw"><Logo/><Links/><a href="/signin">{access}</a><small>© Ziplogistics · San Antonio, Texas · Pilot service</small></footer>
    </main>
  );
}
