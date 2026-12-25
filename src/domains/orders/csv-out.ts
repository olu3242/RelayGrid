/** RFC 4180 CSV writer shared by statement and ledger exports (formula-injection safe for spreadsheet imports). */
export function toCsvSafe(rows: Record<string, unknown>[], cols?: string[]): string {
  const c = cols ?? (rows[0] ? Object.keys(rows[0]) : []);
  const esc = (v: unknown) => {
    let s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; // neutralize spreadsheet formulas; keep negative numbers
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [c.join(","), ...rows.map((r) => c.map((k) => esc(r[k])).join(","))].join("\n") + "\n";
}

export const isoDate = (v: string | null | undefined, fallback: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fallback);
