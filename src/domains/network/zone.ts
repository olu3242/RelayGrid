/** What a zone earns per hour it is open, from planned figures: an estimate before pay for the founder and taxes. */
export const perOpenHour = (deliveries: number, contributionCents: number, overheadCents: number, hours: number) => (hours > 0 ? Math.round((deliveries * contributionCents - overheadCents) / hours) : 0);
/** Deliveries a day needed to earn `targetCents` per open hour; null when a delivery leaves nothing. */
export const deliveriesFor = (targetCents: number, contributionCents: number, overheadCents: number, hours: number) => (contributionCents > 0 ? Math.ceil((targetCents * hours + overheadCents) / contributionCents) : null);
export const hoursOpen = (opens: string, closes: string) => { const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); return (m(closes) - m(opens)) / 60; };
