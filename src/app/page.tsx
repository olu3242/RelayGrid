import Image from "next/image";
import { Flash, Button } from "./_ui/ui";
import Gallery from "./_ui/landing-gallery";
import { ScrollFx } from "./_ui/scroll-fx";
import { Site } from "./_ui/site";
import { checkCoverage, submitInterest } from "./actions";
import { withAnon } from "@/server/db";

export const metadata = { title: { absolute: "Ziplogistics — San Antonio local delivery" }, description: "Schedule local pickup and delivery for your San Antonio business, with a photo at pickup and at the door." };

const STEPS = [
  ["M3 6h18v15H3zM7 3v6M17 3v6M3 11h18", "Schedule a pickup", "Set a collection window that fits your prep time. Repeat it for standing orders."],
  ["M6 8a3 3 0 1 0 0-6 3 3 0 1 0 0 6M18 22a3 3 0 1 0 0-6 3 3 0 1 0 0 6M9 5h8a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h8", "Follow the route", "Your courier collects the packed order. Your customer follows it through a tracking link."],
  ["M21 12a9 9 0 1 1-9-9M8 11l4 4L22 4", "See the handoff", "Open the photos on your order. Ask for a recipient PIN when an order needs an extra check."],
] as const;
const PROOF = [
  ["/zip/t2.webp", "A courier holds a sealed parcel beside the delivery van", "Pickup", "10:42 AM", "Your order as the courier takes it from your counter."],
  ["/zip/t0.webp", "A recipient takes a parcel from the courier at her front door", "Drop-off", "11:18 AM", "The same parcel at the right door, with the time it got there."],
] as const;
const FAQ = [
  ["Where is the pilot available?", "We’re starting in selected San Antonio ZIP codes. Check yours in the coverage section above."],
  ["How do I know my order was picked up and delivered?", "The courier can photograph the parcel at pickup and takes a photo at the door. Both are on your order page with the time. You can also ask for a PIN from the recipient."],
  ["What happens if nobody is home?", "The courier records the attempt with a photo and our team contacts you about a new delivery or a return. Any extra charge follows the terms you agreed when you joined."],
  ["How much does delivery cost?", "It depends on distance, timing and the number of stops. You see the price of each order before you book it."],
  ["Can I schedule recurring pickups?", "Yes. Tell us your days and pickup windows, and orders are created for you. You can skip a date."],
  ["Do couriers shop for my items?", "No. Please pack and label each order before the pickup window."],
  ["Does joining the pilot book a delivery?", "No. It starts a conversation about your business. We confirm coverage and timing with you first."],
] as const;

export default async function Landing({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const signup = (await withAnon((q) => q<{ o: boolean }>("select public.signup_open() o")).catch(() => []))[0]?.o ?? false;   // B133
  const join = signup ? "/apply" : "/#interest";
  return (
    <Site join={join} joinLabel={signup ? "Apply" : "Join the pilot"}>
      <ScrollFx />
      <section className="zw zhero"><div className="rise">
        <p className="zk"><i /> San Antonio, TX · Merchant pilot</p>
        <h1>Local delivery, <em>on your terms.</em></h1>
        <p className="zlead">We pick up from your shop and deliver to your customers across San Antonio. Schedule a regular route or arrange a same-day pickup.</p>
        <div className="zct"><a href={join}>{signup ? "Apply as a merchant" : "Join the merchant pilot"}</a><a href="#coverage">Check your ZIP</a></div>
      </div><Gallery /></section>

      <section className="zlight" id="how"><div className="zw">
        <p className="zk">How it works</p><h2 data-reveal>From your counter to their door.</h2>
        <div className="zroute" data-travel aria-hidden="true"><i /><b /></div>
        <ol className="zcards">{STEPS.map(([path, title, copy], i) => <li key={title} data-reveal><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d={path} /></svg><small aria-hidden="true">0{i + 1}</small><h3>{title}</h3><p>{copy}</p></li>)}</ol>
      </div></section>

      <section className="zw zproof" id="proof">
        <div><p className="zk">Photo proof</p><h2 data-reveal>A photo when it leaves. A photo when it lands.</h2><p className="zlead">When a customer asks where their order is, look it up. Photos from both ends are kept with the order, where you and your team can open them.</p></div>
        <div className="zshots">{PROOF.map(([src, alt, name, at, copy]) => <figure key={name} data-reveal><div><Image src={src} alt={alt} width={621} height={621} unoptimized /><span><b>{name}</b>{at}</span></div><figcaption>{copy}</figcaption></figure>)}
          <p className="zfine">Example photos and times.</p></div>
      </section>

      <section className="zw zcity" id="business"><div role="img" aria-label="San Antonio skyline at golden hour" data-reveal />
        <div><p className="zk">For merchants</p><h2 data-reveal>One pickup. Multiple stops.</h2><p className="zlead">Have several orders heading the same way? We group compatible deliveries into a single route. Couriers see the pay, mileage and estimated time before accepting.</p><a className="zmore" href={join}>Talk about your route</a></div></section>

      <section className="zw zforms">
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

      <section className="zlight" id="faq"><div className="zw zfaq"><div><p className="zk">FAQ</p><h2 data-reveal>Common questions</h2><p>Something else? <a href="#interest">Ask us in the form.</a></p></div>
        <div>{FAQ.map(([q, a]) => <details key={q} name="faq"><summary>{q}</summary><p>{a}</p></details>)}</div></div></section>
    </Site>
  );
}
