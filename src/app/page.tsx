import { Flash, Button } from "./_ui/ui";
import { checkCoverage, submitInterest } from "./actions";
import Link from "next/link";
import { withAnon } from "@/server/db";

export default async function Landing({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const signup = (await withAnon((q) => q<{ o: boolean }>("select public.signup_open() o")).catch(() => []))[0]?.o ?? false;   // B133
  return (
    <main className="grid-bg min-h-dvh">
      <nav className="mx-auto flex max-w-6xl items-center justify-between px-6 py-6">
        <div className="font-display text-lg font-bold tracking-tight">Relay<span className="text-signal">Grid</span></div>
        <Link href="/signin" className="text-sm text-cloud/70 hover:text-cloud">Sign in</Link>
      </nav>
      <section className="mx-auto max-w-6xl px-6 pb-16 pt-10 md:pt-20">
        <p className="rise mb-4 inline-flex rounded-full border border-signal/30 bg-signal/10 px-3 py-1 text-xs text-signal">San Antonio pilot · founder-operated</p>
        <h1 className="rise font-display max-w-3xl text-4xl font-semibold leading-tight tracking-tight md:text-6xl">
          Local delivery that shows up on time — and pays couriers fairly.
        </h1>
        <p className="rise mt-6 max-w-2xl text-lg text-cloud/70">
          Scheduled and same-day routes for florists, bakeries, pharmacies and neighborhood shops. Transparent per-delivery pricing,
          proof of delivery on every drop, and couriers paid at least $20/hour estimated net — before tips.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a href="#coverage" className="glow rounded-xl bg-signal px-5 py-3 font-semibold text-carbon">Check your ZIP</a>
          <a href={signup ? "/apply" : "#interest"} className="rounded-xl border border-cloud/20 px-5 py-3 font-semibold">{signup ? "Apply as a merchant" : "Join the merchant pilot"}</a>
        </div>
      </section>
      <section className="mx-auto grid max-w-6xl gap-4 px-6 md:grid-cols-3">
        {[
          ["Reliable windows", "Routes are planned against your delivery windows, with live status and tracking links for recipients."],
          ["Proof on every drop", "Pickup scans, delivery photos and optional recipient PINs — stored as tamper-evident records."],
          ["Fair by design", "Every offer shows guaranteed pay, miles and time up front. Couriers are never penalized for declining."],
        ].map(([t, d]) => (
          <div key={t} className="glass rise rounded-2xl p-6"><h3 className="font-display text-lg font-semibold">{t}</h3><p className="mt-2 text-sm text-cloud/65">{d}</p></div>
        ))}
      </section>
      <section className="mx-auto grid max-w-6xl gap-6 px-6 py-16 md:grid-cols-2">
        <div id="coverage" className="glass rounded-2xl p-6">
          <h2 className="font-display text-2xl font-semibold">Do we deliver to you?</h2>
          <p className="mt-1 text-sm text-cloud/60">Coverage is read live from the pilot service area.</p>
          {(sp.zip !== undefined) && <div className="mt-4"><Flash sp={sp} /></div>}
          <form action={checkCoverage} className="mt-4 flex gap-2">
            <input name="postal_code" inputMode="numeric" pattern="\d{5}" placeholder="78210" aria-label="ZIP code" defaultValue={typeof sp.zip === "string" ? sp.zip : ""} />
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
            <label className="flex-row! items-start gap-2 sm:col-span-2"><input type="checkbox" name="consent" required className="mt-1 w-auto!" /> I agree to be contacted about the RelayGrid pilot. No marketing lists.</label>
            <div className="sm:col-span-2"><Button type="submit">Request a pilot conversation</Button></div>
          </form>
        </div>
      </section>
      <footer className="mx-auto max-w-6xl px-6 pb-10 text-xs text-cloud/40">Pilot service. Pricing and courier compensation are versioned pilot policies and may change after review.</footer>
    </main>
  );
}
