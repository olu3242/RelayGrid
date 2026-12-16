import { describe, expect, it } from "vitest";
import { esc, money, renderInvoiceHtml, type InvoiceDoc } from "@/domains/finance/invoice-document";
import { SimulatedPaymentProvider, UnsupportedProviderOperation, assertCapability, assertCurrency, toTransaction } from "@/server/adapters/payments";

const doc = (over: Partial<InvoiceDoc["invoice"]> = {}): InvoiceDoc => ({
  invoice: { invoice_number: "INV-202612-ABCDEF-0001", period_start: "2026-12-01", period_end: "2026-12-15", issued_at: "2026-12-16T12:00:00Z", due_on: "2026-12-30",
    status: "issued", void_reason: null, simulated: true, charges_cents: "123456", credits_cents: "300", total_cents: "123156", currency: "USD",
    policy_snapshot: { payments_mode: "simulation" }, merchant: "Alamo <Florist>", collected_cents: "0", outstanding_cents: "123156", aging_bucket: "current", ...over },
  lines: [{ line_no: 1, kind: "revenue_recognition", description: "delivery <script>alert(1)</script>", amount_cents: "123456", pricing_version: "v2" },
          { line_no: 2, kind: "credit", description: "service credit", amount_cents: "-300", pricing_version: null }],
});

describe("B80 invoice document", () => {
  it("formats integer minor units exactly, without floating point", () => {
    expect(money(0)).toBe("$0.00");
    expect(money("123456")).toBe("$1,234.56");
    expect(money(-300)).toBe("-$3.00");
    expect(money("900719925474099312")).toBe("$9,007,199,254,740,993.12");   // beyond Number precision
    expect(money(5)).toBe("$0.05");
  });
  it("escapes every interpolated value", () => {
    const html = renderInvoiceHtml(doc());
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("Alamo &lt;Florist&gt;");
    expect(esc(`"'&`)).toBe("&quot;&#39;&amp;");
  });
  it("shows totals, a simulated banner, and a void banner when voided", () => {
    const html = renderInvoiceHtml(doc());
    expect(html).toContain("$1,231.56");
    expect(html).toContain("-$3.00");
    expect(html).toMatch(/SIMULATED/);
    expect(html).not.toMatch(/VOID/);
    expect(renderInvoiceHtml(doc({ status: "void", void_reason: "wrong contact" }))).toMatch(/VOID — wrong contact/);
  });
});

describe("B80 provider capabilities and currency", () => {
  it("supports USD only and fails explicitly otherwise", () => {
    expect(() => assertCurrency("USD")).not.toThrow();
    expect(() => assertCurrency("EUR")).toThrow(UnsupportedProviderOperation);
    expect(() => new SimulatedPaymentProvider().authorize("i1", 100, { currency: "GBP" })).toThrow(/GBP is not supported/);
    expect(() => toTransaction(new SimulatedPaymentProvider().capture("i1", 100), new Date(), "JPY")).toThrow(/JPY/);
  });
  it("declares capabilities and refuses undeclared ones or unknown providers", () => {
    expect(() => assertCapability("simulated", "list_transactions")).not.toThrow();
    expect(() => assertCapability("simulated", "multi_currency")).toThrow(/does not support multi_currency/);
    expect(() => assertCapability("stripe", "payout")).toThrow(/not integrated \(BLK-003\)/);
  });
  it("maps a provider event to the provider's transaction record", () => {
    const at = new Date("2026-12-16T10:00:00Z");
    expect(toTransaction(new SimulatedPaymentProvider().capture("i1", 2500), at)).toEqual({ id: "sim_i1_capture", type: "payment.captured", intent_id: "i1",
      to: "CAPTURED", amount_cents: 2500, currency: "USD", created_at: "2026-12-16T10:00:00.000Z" });
    expect(toTransaction(new SimulatedPaymentProvider().settlePayout("p1"), at)).toMatchObject({ payout_id: "p1", to: "PAID" });
  });
});
