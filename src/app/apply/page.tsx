import Link from "next/link";
import { redirect } from "next/navigation";
import { withAnon, withService } from "@/server/db";
import { clientAddress, hit, requestHeaders } from "@/server/rate-limit";
import { loadPolicies } from "@/server/services/operations";
import { samplePrices } from "@/domains/pricing/samples";
import { Button, Flash, usd } from "../_ui/ui";
import { apply } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Become a merchant" };
const KINDS = ["florist", "bakery", "restaurant", "pharmacy", "retail", "medical", "legal", "other"];

/** B133: area first, then prices, then the application. Closed while its switch is off: visitors get the short form on the front page. */
export default async function Apply({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, zip = typeof sp.zip === "string" && /^\d{5}$/.test(sp.zip) ? sp.zip : null, done = typeof sp.ok === "string";
  if (!(await withAnon((q) => q<{ o: boolean }>("select public.signup_open() o")))[0]!.o) redirect("/#interest");
  const limited = zip !== null && !(await hit("coverage_ip", clientAddress(await requestHeaders()))).allowed;
  const area = zip && !limited ? (await withAnon((q) => q<{ serviceable: boolean; territory_name: string | null }>("select * from public.check_service_availability($1)", [zip])))[0] ?? null : null;
  const prices = area?.serviceable ? await withService(null, async (q) => { const p = await loadPolicies(q); return samplePrices(p.pricing, p.compensation); }) : [];
  return (
    <main className="grid-bg min-h-dvh px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-2xl">
        <Link href="/" className="font-display text-lg font-bold tracking-tight">Zip<span className="text-signal">logistics</span></Link>
        <h1 className="font-display mt-8 text-3xl font-semibold">Deliver with us</h1>
        <p className="mt-2 text-cloud/75">Check your area, see what a delivery costs, and apply. Applying is free.</p>
        <div className="mt-6"><Flash sp={sp} /></div>
        {!done && <section className="glass mt-6 rounded-2xl p-6">
          <h2 className="font-display text-xl font-semibold">1. Where do we collect?</h2>
          <form method="get" className="mt-4 flex flex-wrap items-end gap-3"><label className="min-w-40! flex-1">ZIP code of your shop<input name="zip" inputMode="numeric" pattern="\d{5}" required defaultValue={zip ?? ""} /></label><Button variant={area?.serviceable ? "ghost" : "primary"}>Check</Button></form>
          {limited && <p role="status" className="mt-3 text-sm text-amber-200">Too many checks from this connection. Try again in a few minutes.</p>}
          {zip && !limited && !area?.serviceable && <p role="status" className="mt-3 text-sm text-amber-200">We do not collect in {zip} yet. <Link className="underline underline-offset-4" href="/#interest">Leave your details</Link> and we will tell you when we do.</p>}
          {area?.serviceable && <p role="status" className="mt-3 text-sm text-signal">We collect in {zip}.</p>}
        </section>}
        {!done && area?.serviceable && <>
          <section className="glass mt-4 rounded-2xl p-6">
            <h2 className="font-display text-xl font-semibold">2. What it costs</h2>
            <table className="mt-4 w-full text-sm"><caption className="sr-only">Sample prices</caption><thead><tr className="text-left text-cloud/60"><th className="pb-2 font-medium">Distance by road</th><th className="pb-2 text-right font-medium">One parcel</th></tr></thead>
              <tbody>{prices.map((p) => <tr key={p.miles} className="border-t border-cloud/10"><td className="py-2">{p.miles} miles</td><td className="py-2 text-right font-semibold">{usd(p.cents)}</td></tr>)}</tbody></table>
            <p className="mt-3 text-xs text-cloud/60">Examples at today&apos;s prices. You see the exact price of every delivery before you book it.</p>
          </section>
          <section className="glass mt-4 rounded-2xl p-6">
            <h2 className="font-display text-xl font-semibold">3. Your business</h2>
            <form action={apply} className="mt-4 grid gap-3 sm:grid-cols-2"><input type="hidden" name="postal_code" value={zip!} />
              <label className="sm:col-span-2">Business name<input name="business_name" required minLength={2} maxLength={60} autoComplete="organization" /></label>
              <label className="sm:col-span-2">Pickup address in {zip}<input name="pickup_address" required minLength={5} maxLength={300} autoComplete="street-address" /></label>
              <label>Your name<input name="contact_name" required maxLength={120} autoComplete="name" /></label><label>Phone<input name="contact_phone" type="tel" required pattern="\+?[0-9 \(\)\-]{7,20}" autoComplete="tel" /></label>
              <label>Email<input name="contact_email" type="email" required maxLength={254} autoComplete="email" /></label><label>Kind of business<select name="category" defaultValue="retail">{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
              <label>Deliveries a day, about<input name="est_daily_orders" type="number" min={0} max={10000} defaultValue={5} /></label>
              <label className="flex-row! items-start gap-2 sm:col-span-2"><input type="checkbox" name="consent" required className="mt-1 w-auto!" />You may contact me about this application.</label>
              <div><Button>Apply</Button></div></form>
          </section></>}
      </div>
    </main>
  );
}
