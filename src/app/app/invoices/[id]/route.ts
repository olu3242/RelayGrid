import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { asUser } from "@/server/auth";
import { renderInvoiceHtml, type InvoiceDoc } from "@/domains/finance/invoice-document";

export const dynamic = "force-dynamic";

/**
 * B80 invoice document. merchant_invoice_document allows the merchant organization's owner/admin/finance and platform
 * owner/admin/finance; anyone else gets 404 (no existence leak). `?download=1`
 * serves it as an attachment; the document is HTML so it prints to PDF from any browser.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const id = z.uuid().safeParse((await ctx.params).id);
  if (!id.success) return NextResponse.json({ error: "not found" }, { status: 404 });
  // merchant_invoice_document checks the role in SQL (merchant org owner/admin/finance or platform owner/admin/finance)
  const doc = await asUser((q) => q<{ d: InvoiceDoc }>("select public.merchant_invoice_document($1) d", [id.data])).then((r) => r[0]!.d)
    .catch((e: unknown) => { if (/invoice not found/.test((e as Error).message)) return null; throw e; });
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:" };
  if (req.nextUrl.searchParams.get("download") === "1") headers["content-disposition"] = `attachment; filename="${doc.invoice.invoice_number}.html"`;
  return new NextResponse(renderInvoiceHtml(doc), { headers });
}
