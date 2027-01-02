import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { TABLES, type TableName } from "@/domains/reporting/model";
import { withService } from "./db";
import { log } from "./log";
import { clientAddress, hit } from "./rate-limit";

/** A page stays well under the 4.5 MB a hosted answer may hold; a row is about half a kilobyte. */
export const PAGE_ROWS = 5000;
const answer = (status: number, body: unknown, headers?: Record<string, string>) => NextResponse.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const fail = (status: number, message: string, headers?: Record<string, string>) => answer(status, { error: message }, headers);

/** Power BI keeps a user name and password in its own credential store (Basic), so the key never stands in the report file. Other tools may send a Bearer. */
export function keyFrom(header: string | null): string | null {
  const [, scheme, value] = /^(Basic|Bearer) ([\w+/=-]+)$/i.exec(header ?? "") ?? [];
  const key = scheme?.toLowerCase() === "basic" ? Buffer.from(value!, "base64").toString("utf8").replace(/^[^:]*:/, "") : value;
  return key && /^rgr_[0-9a-f]{48}$/.test(key) ? key : null;
}
const Ask = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional(), page: z.coerce.number().int().min(1).max(10_000).default(1) });
const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(ms);

export async function reportFeed(req: NextRequest, table: string, rowsPerPage = PAGE_ROWS) {
  try {
    const key = keyFrom(req.headers.get("authorization"));
    const id = key ? (await withService(null, (q) => q<{ k: string | null }>("select public.use_report_key($1)::text k", [createHash("sha256").update(key).digest("hex")])))[0]!.k : null;
    const l = id ? await hit("report_key", id) : await hit("api_denied_ip", clientAddress(req.headers));
    if (!l.allowed) return fail(429, "Too many requests. Try again shortly.", { "retry-after": String(l.retryAfterSeconds) });
    if (!id) return fail(401, "Sign in with a report key: any user name, and the key as the password.", { "www-authenticate": 'Basic realm="Ziplogistics reports"' });
    if (!Object.hasOwn(TABLES, table)) return fail(404, `There is no such table. Choose one of: ${Object.keys(TABLES).join(", ")}.`);
    const ask = Ask.safeParse(Object.fromEntries(req.nextUrl.searchParams));
    if (!ask.success) return fail(422, "from and to are days such as 2027-01-31; page is a number from 1.");
    const { page } = ask.data, to = ask.data.to ?? day(Date.now()), from = ask.data.from ?? day(Date.parse(`${to}T12:00:00Z`) - 729 * 86_400_000);
    const rows = (await withService(null, (q) => q<{ r: object }>("select r from public.report_rows($1, $2, $3, $4, $5) r", [table as TableName, from, to, rowsPerPage + 1, (page - 1) * rowsPerPage]))).map((x) => x.r);
    return answer(200, { table, from, to, rows: rows.slice(0, rowsPerPage), next: rows.length > rowsPerPage ? page + 1 : null });
  } catch (e) {
    if ((e as { code?: string }).code === "22023") return fail(422, "from must come before to, at most three years apart.");
    log.error("report feed failed", { error: (e as Error).message });
    return fail(500, "Something went wrong here. Try again.");
  }
}
