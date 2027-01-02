/** Interpret a `datetime-local` value (no zone) as America/Chicago wall time; returns ISO UTC. DST-aware. */
export function chicagoLocalToIso(local: string): string {
  const asUtc = new Date(`${local}Z`);
  if (Number.isNaN(asUtc.getTime())) throw new Error("invalid date/time");
  const offsetMin = (d: Date) => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", timeZoneName: "longOffset" }).formatToParts(d).find((x) => x.type === "timeZoneName")!.value;
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(p);
    return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  };
  const first = new Date(asUtc.getTime() - offsetMin(asUtc) * 60000);
  return new Date(asUtc.getTime() - offsetMin(first) * 60000).toISOString();
}

/** The reverse: a value for a `datetime-local` input, in America/Chicago wall time. */
export const toChicagoLocal = (d: Date | string | null) => (d ? new Date(d).toLocaleString("sv-SE", { timeZone: "America/Chicago" }).slice(0, 16).replace(" ", "T") : "");

/** The next time the clock in San Antonio shows `hhmm`: today, or tomorrow when that is over. */
export function nextChicago(hhmm: string, now = new Date()): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) throw new Error("choose a time");
  const day = (d: Date) => toChicagoLocal(d).slice(0, 10), today = chicagoLocalToIso(`${day(now)}T${hhmm}`);
  return new Date(today) > now ? today : chicagoLocalToIso(`${new Date(Date.parse(`${day(now)}T12:00:00Z`) + 86400e3).toISOString().slice(0, 10)}T${hhmm}`);
}

/** "Tue, Jan 5, 1:00 PM to 3:00 PM" in San Antonio time. */
export const timeWords = (s: Date, e: Date) => {
  const f = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleString("en-US", { timeZone: "America/Chicago", ...o });
  return `${f(s, { weekday: "short", month: "short", day: "numeric" })}, ${f(s, { hour: "numeric", minute: "2-digit" })} to ${f(e, { hour: "numeric", minute: "2-digit" })}`;
};
