import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApproximateTravel } from "@/domains/geo";
import { CAPACITY_DEFAULT, ON_TIME_DEFAULT, planCapacityAware, type CourierState, type PendingOrder } from "@/domains/dispatch/capacity-aware";
import { courierHours, nextFree, promiseFits, type Span } from "@/domains/dispatch/promise";
import { composeMessage, type ClaimedMessage } from "@/domains/messages/outbound";
import { compareDispatch, BENCHMARK_DEFAULT } from "@/domains/simulation/dispatch-benchmark";
import { verifyTwilioSignature } from "@/server/adapters/messaging";
import { StripeTest } from "@/server/adapters/stripe-test";
import { switchMissing } from "@/server/connection-settings";
import { isPublicAddress, post, signWebhook, webhookSecret, webhookUrl } from "@/server/services/merchant-webhooks";

const H = 3_600_000, T0 = Date.parse("2027-01-04T18:00:00Z");
const span = (a: number, b: number): Span => ({ start: new Date(T0 + a * H), end: new Date(T0 + b * H) });
afterEach(() => vi.unstubAllEnvs());

describe("B116 a delivery time that can be kept", () => {
  const shift = [span(0, 4)];
  it("counts only the hours of a shift inside the time", () => { expect(courierHours([span(0, 4), span(3, 8)], span(2, 5).start, span(2, 5).end)).toBe(4); });
  it("fills an hour up to what a courier can do, and no further", () => {
    const booked = [span(0, 2), span(0, 2), span(0, 2)];
    expect(promiseFits(booked.slice(1), shift, 1.5, span(0, 2))).toBe(true);
    expect(promiseFits(booked, shift, 1.5, span(0, 2))).toBe(false);
    expect(nextFree(booked, shift, 1.5, [span(0, 2), span(1, 3), span(2, 4)])).toEqual(span(1, 3));
  });
  it("sees a full afternoon behind a free-looking hour", () => {
    // six wide orders need the whole shift; a seventh in its own quiet hour would push one of them over
    expect(promiseFits(Array.from({ length: 6 }, () => span(0, 4)), shift, 1.5, span(1, 3))).toBe(false);
  });
  it("promises nothing when nobody is on shift", () => { expect(promiseFits([], [], 1.5, span(0, 2))).toBe(false); });
});

describe("B117 a promised order goes out at its last safe moment", () => {
  const now = new Date(T0), min = (m: number) => new Date(T0 + m * 60_000), at = { lat: 29.426, lng: -98.4861 };
  const order = (id: string, o: Partial<PendingOrder> = {}): PendingOrder => ({ id, merchantId: "m", pickup: at, dropoff: { lat: 29.456, lng: -98.466 }, packages: 1, weightGrams: 900, revenueCents: 1500, readyAt: now, createdAt: min(-5), windowEnd: min(300), ...o });
  const k: CourierState = { id: "k", at, freeAt: now, shiftEnd: min(600), capacityParcels: 8, maxWeightGrams: 40_000 };
  const plan = (o: PendingOrder[], on: boolean, can = (_p: unknown, _k: unknown, atRisk?: boolean) => Boolean(atRisk)) => planCapacityAware(o, [k], [], { ...CAPACITY_DEFAULT, now, ...(on ? { onTime: ON_TIME_DEFAULT } : {}) }, new ApproximateTravel(13000, 22), can);
  it("only an order that is about to be late may use the smaller margin, and only when it is on", () => {
    expect(plan([order("calm")], true).routes).toHaveLength(0);
    expect(plan([order("soon", { windowEnd: min(45) })], true).routes).toHaveLength(1);
    expect(plan([order("soon", { windowEnd: min(45) })], false).routes).toHaveLength(0);
  });
  it("an order on the late list may go at once; one that is held back says why", () => {
    expect(plan([order("listed", { late: true })], true).routes).toHaveLength(1); expect(plan([order("listed", { late: true })], false).routes).toHaveLength(0);
    expect(plan([order("calm")], true).carried).toEqual([{ orderId: "calm", reason: "earns_too_little_for_now" }]);
  });
  it("a route that would lose money stays back, however late", () => { expect(plan([order("late", { windowEnd: min(-20) })], true, () => false).routes).toHaveLength(0); });
  it("the order that can still be on time goes before one that is late already", () => {
    const far = { lat: 29.55, lng: -98.6 }, far2 = { lat: 29.3, lng: -98.35 };
    const p = plan([order("lost", { windowEnd: min(-20), pickup: far2, dropoff: { lat: 29.28, lng: -98.33 } }), order("soon", { windowEnd: min(75), pickup: at, dropoff: far })], true, () => true);
    expect(p.routes[0]!.orderIds).toContain("soon");
  });
});

describe("B116 + B117 on the same simulated days", () => {
  it("fewer deliveries are late than today, on demand the settings were not chosen with; nothing is lost from the count", () => {
    const b = { ...BENCHMARK_DEFAULT, seed: 31, couriers: 4 };
    const before = compareDispatch(b).capacity, after = compareDispatch({ ...b, onTime: ON_TIME_DEFAULT, promisePerHour: 1.5 }).capacity;
    expect(after.orders.delayed).toBeLessThan(before.orders.delayed * 0.75);
    expect(after.booking!.asked).toBe(after.booking!.kept + after.booking!.moved + after.booking!.declined);
    expect(after.contributionCents).toBeGreaterThan(0);
  }, 120_000);
});

describe("B120 messages", () => {
  it("accepts only what the text provider signed", () => {
    const f = { From: "+12105550142", Body: "STOP", AccountSid: "AC1" }, url = "https://app.test/api/webhooks/twilio", sig = createHmac("sha1", "tok").update(`${url}AccountSidAC1BodySTOPFrom+12105550142`).digest("base64");
    expect(verifyTwilioSignature(url, f, sig, "tok")).toBe(true);
    expect(verifyTwilioSignature(url, { ...f, From: "+12105550199" }, sig, "tok")).toBe(false);
    expect(verifyTwilioSignature(url, f, sig, "other")).toBe(false); expect(verifyTwilioSignature(url, f, null, "tok")).toBe(false); expect(verifyTwilioSignature(url, f, sig, undefined)).toBe(false);
  });
  it("says when a late delivery is now expected, and sends the week in words", () => {
    const m: ClaimedMessage = { id: "1", kind: "recipient_update", channel: "sms", template: "running_late", to: "x", token: null, merchant: "Alamo Florist", reference: "r", window_end: "2027-01-05T20:30:00Z", alert: null };
    expect(composeMessage(m, "https://a.test").text).toBe("Your delivery from Alamo Florist is running late. It is now expected around Tue 2:30 PM. Reply STOP to end.");
    expect(composeMessage({ ...m, kind: "report", channel: "email", template: "weekly_report", alert: "Week of Jan 4." }, "https://a.test").text).toBe("Week of Jan 4.\n\nhttps://a.test/app/week");
  });
});

describe("B118/B119 asking the payment provider what it has", () => {
  const provider = (pages: Record<string, object>, log: string[] = []) => new StripeTest("sk_test_x", "https://api.test", (async (u: string, i: RequestInit) => { const p = String(u).replace("https://api.test/v1/", ""); log.push(`${i.method} ${p}`);
    const k = Object.keys(pages).find((x) => p.startsWith(x)); return new Response(JSON.stringify(k ? pages[k] : { error: { code: "resource_missing" } }), { status: k ? 200 : 404 }); }) as typeof fetch);
  it("finds an earlier transfer, but not one that was taken back", async () => {
    expect(await provider({ transfers: { data: [{ id: "tr_old", amount: 900, reversed: true }, { id: "tr_1", amount: 900, reversed: false }] } }).findTransfer("p1")).toEqual({ id: "tr_1", amountCents: 900 });
    expect(await provider({ transfers: { data: [] } }).findTransfer("p1")).toBeNull();
  });
  it("reads every page, and leaves out charges that failed", async () => {
    const log: string[] = [], c = (id: string, status = "succeeded") => ({ id, status, amount: 500, created: 1_800_000_000, payment_intent: `pi_${id}`, metadata: { invoice_payment_id: "i1" } });
    let page = 0;
    const s = new StripeTest("sk_test_x", "https://api.test", (async (u: string) => { log.push(String(u)); return new Response(JSON.stringify(String(u).includes("/transfers") ? { data: [] } : page++ ? { data: [c("b"), c("x", "failed")], has_more: false } : { data: [c("a")], has_more: true })); }) as typeof fetch);
    expect((await s.listActivity(new Date(0), new Date())).map((x) => [x.id, x.payment_ref, x.target])).toEqual([["a", "pi_a", "i1"], ["b", "pi_b", "i1"]]);
    expect(log.filter((u) => u.includes("starting_after=a"))).toHaveLength(1);
    await expect(provider({ transfers: { data: [] }, charges: {} }).listActivity(new Date(0), new Date())).rejects.toThrow("without a list");      // never read as "no payments"
  });
  it("an account that is already gone counts as deleted", async () => {
    expect(await provider({ "accounts/acct_1": { deleted: true } }).deleteAccount("acct_1")).toBe("deleted"); expect(await provider({}).deleteAccount("acct_1")).toBe("already_absent");
  });
});

describe("B122 updates never reach inside our network", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "nonsense"])("refuses %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(["8.8.8.8", "172.32.0.1", "2606:4700::1111"])("allows %s", (ip) => expect(isPublicAddress(ip)).toBe(true));
  it.each(["http://shop.example.com/x", "https://127.0.0.1/x", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://localhost/", "https://user:pw@shop.example.com/", "https://shop.example.com:8080/", "ftp://shop.example.com/", "shop"])("does not accept %s", (u) => { vi.stubEnv("APP_ENV", "production"); expect(() => webhookUrl(u)).toThrow(); });
  it("accepts a normal address, and this machine only in local tests", () => {
    vi.stubEnv("APP_ENV", "production"); expect(webhookUrl("https://shop.example.com/hook?a=1")).toBe("https://shop.example.com/hook?a=1"); expect(() => webhookUrl("http://127.0.0.1:9/x")).toThrow();
    vi.stubEnv("APP_ENV", "ci"); expect(webhookUrl("http://127.0.0.1:9/x")).toBe("http://127.0.0.1:9/x");
  });
  it("checks the address behind the name when it connects", async () => {
    vi.stubEnv("APP_ENV", "production");
    vi.resetModules(); vi.doMock("node:dns", () => ({ lookup: (_h: string, _o: unknown, cb: (e: null, a: object[]) => void) => cb(null, [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }]) }));
    const { post: fresh } = await import("@/server/services/merchant-webhooks");
    await expect(fresh("https://rebind.example.com/x", "{}", {})).rejects.toThrow("address not allowed");
    vi.doUnmock("node:dns"); expect(post).toBeTypeOf("function");
  });
  it("signs with a secret that depends on the connection and its version", () => {
    const key = "k".repeat(32), s1 = webhookSecret("w1", 1, key);
    expect(new Set([s1, webhookSecret("w1", 2, key), webhookSecret("w2", 1, key)]).size).toBe(3); expect(() => webhookSecret("w1", 1, "short")).toThrow("WEBHOOK_SIGNING_KEY");
    expect(signWebhook("{}", [s1], 5)).toBe(`t=5,v1=${createHmac("sha256", s1).update("5.{}").digest("hex")}`);
  });
});

it("switches say what is missing before they can be turned on", () => {
  expect(switchMissing("merchant_webhooks", {})).toEqual(["WEBHOOK_SIGNING_KEY"]); expect(switchMissing("weekly_report", {})).toEqual(["EMAIL_PROVIDER"]);
  expect(switchMissing("delivery_promise", {})).toEqual([]); expect(switchMissing("late_control", {})).toEqual([]); expect(switchMissing("merchant_api", {})).toEqual([]);
});
