import { timeWords, toChicagoLocal } from "@/lib/time";

export type FreeTime = { starts_at: Date; ends_at: Date; kind?: string | null; bps?: number };
/** B128: what a time does to the price, in words; nothing when it does nothing. */
export const priceWords = (t: FreeTime) => (!t.bps ? "" : t.bps < 0 ? ` (up to ${-t.bps / 100}% less)` : ` (${t.bps / 100}% more${t.kind === "busy" ? ", nearly full" : ""})`);
/** B116: times that can still be promised. The value carries both ends, in San Antonio time. */
export function TimeSelect({ times, label, empty, required }: { times: FreeTime[]; label: string; empty?: string; required?: boolean }) {
  return <select name="free_time" aria-label={label} required={required} defaultValue="">{empty !== undefined && <option value="">{empty}</option>}
    {times.map((t) => <option key={`${+t.starts_at}-${+t.ends_at}`} value={`${toChicagoLocal(t.starts_at)}/${toChicagoLocal(t.ends_at)}`}>{timeWords(t.starts_at, t.ends_at)}{priceWords(t)}</option>)}</select>;
}
