import { timeWords, toChicagoLocal } from "@/lib/time";

export type FreeTime = { starts_at: Date; ends_at: Date };
/** B116: times that can still be promised. The value carries both ends, in San Antonio time. */
export function TimeSelect({ times, label, empty, required }: { times: FreeTime[]; label: string; empty?: string; required?: boolean }) {
  return <select name="free_time" aria-label={label} required={required} defaultValue="">{empty !== undefined && <option value="">{empty}</option>}
    {times.map((t) => <option key={+t.starts_at} value={`${toChicagoLocal(t.starts_at)}/${toChicagoLocal(t.ends_at)}`}>{timeWords(t.starts_at, t.ends_at)}</option>)}</select>;
}
