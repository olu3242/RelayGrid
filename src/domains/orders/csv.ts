import { z } from "zod";

/** RFC 4180-style CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

const zip = z.string().regex(/^\d{5}$/, "must be a 5-digit ZIP");
const optNum = z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number().finite().optional());
export const CsvOrderRow = z.object({
  merchant_reference: z.string().trim().min(1).max(80),
  pickup_address: z.string().trim().min(5),
  pickup_postal_code: zip,
  pickup_lat: optNum, pickup_lng: optNum,
  dropoff_address: z.string().trim().min(5),
  dropoff_postal_code: zip,
  dropoff_lat: optNum, dropoff_lng: optNum,
  recipient_name: z.string().trim().min(1).max(120),
  recipient_phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, "invalid phone"),
  package_count: z.preprocess((v) => (v === "" || v == null ? 1 : Number(v)), z.number().int().min(1).max(50)),
  weight_grams: z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number().int().min(1).max(45000).optional()),
  window_start: z.string().datetime({ offset: true }).optional().or(z.literal("").transform(() => undefined)),
  window_end: z.string().datetime({ offset: true }).optional().or(z.literal("").transform(() => undefined)),
  dropoff_instructions: z.string().max(500).optional(),
});
export type CsvOrderRow = z.infer<typeof CsvOrderRow>;

export const REQUIRED_HEADERS = ["merchant_reference", "pickup_address", "pickup_postal_code", "dropoff_address", "dropoff_postal_code", "recipient_name", "recipient_phone"] as const;

export interface CsvResult { rows: CsvOrderRow[]; errors: { row: number; message: string }[] }

/** Validates every row; the batch is only submitted if there are zero errors (all-or-nothing, mirrored in SQL). */
export function validateOrderCsv(text: string, maxRows = 500): CsvResult {
  const table = parseCsv(text);
  const errors: CsvResult["errors"] = [];
  if (table.length < 2) return { rows: [], errors: [{ row: 0, message: "CSV needs a header row and at least one order" }] };
  const header = table[0]!.map((h) => h.trim().toLowerCase());
  for (const h of REQUIRED_HEADERS) if (!header.includes(h)) errors.push({ row: 1, message: `missing column ${h}` });
  if (errors.length) return { rows: [], errors };
  if (table.length - 1 > maxRows) return { rows: [], errors: [{ row: 0, message: `at most ${maxRows} rows per import` }] };
  const rows: CsvOrderRow[] = [];
  const refs = new Set<string>();
  table.slice(1).forEach((cells, i) => {
    const obj = Object.fromEntries(header.map((h, j) => [h, cells[j] ?? ""]));
    const parsed = CsvOrderRow.safeParse(obj);
    if (!parsed.success) {
      errors.push({ row: i + 2, message: parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ") });
    } else if (refs.has(parsed.data.merchant_reference)) {
      errors.push({ row: i + 2, message: `duplicate merchant_reference ${parsed.data.merchant_reference} in file` });
    } else {
      refs.add(parsed.data.merchant_reference);
      rows.push(parsed.data);
    }
  });
  return { rows: errors.length ? [] : rows, errors };
}
