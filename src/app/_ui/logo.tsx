import Link from "next/link";
import { MARK } from "@/lib/brand";

/** The logo on every page. It always leads to the landing page. */
export function Logo({ className = "" }: { className?: string }) {
  return <Link href="/" aria-label="Ziplogistics home" className={`font-display inline-flex min-h-11 items-center gap-2.5 rounded-lg text-xl font-semibold tracking-[-.035em] text-cloud transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent ${className}`}>
    <svg viewBox="0 0 40 40" className="size-8 flex-none" aria-hidden="true" dangerouslySetInnerHTML={{ __html: MARK }} /><span>Zip<span className="font-normal">logistics</span></span></Link>;
}
