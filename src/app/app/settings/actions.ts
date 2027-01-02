"use server";
import { redirect } from "next/navigation";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { holdsEverySingle, policySamples } from "@/domains/economics/policy-diff";
import { withFlash } from "@/lib/flash";
import { dbErrorMessage } from "@/server/db";
import { SWITCHES, switchMissing, type SwitchKey } from "@/server/connection-settings";

const P = "/app/settings";
const cents = (f: FormData, k: string) => {
  const v = num(f, k);
  if (v === null || !Number.isFinite(v) || v < 0 || v > 1_000_000) throw new Error("Enter an amount in dollars.");
  return Math.round(v * 100);
};

/** B98: look up one account by its exact address. The address stays out of the URL: the page re-reads the account by id. */
export async function findAccount(f: FormData) {
  let id: string | null;
  try { id = (await asUser((q) => q<{ id: string | null }>("select public.find_account($1)::text id", [str(f, "email")])))[0]!.id; }
  catch (e) { redirect(withFlash(P, "error", dbErrorMessage(e))); }
  redirect(id ? `${P}?account=${id}#account` : withFlash(P, "error", "No account uses that address."));
}

export async function accountStatus(f: FormData) {
  return act(P, async () => {
    const status = str(f, "status");
    if (!["active", "suspended"].includes(status)) throw new Error("Choose suspend or restore.");
    await asUser((q) => q("select public.set_account_status($1, $2, $3)", [str(f, "user"), status, str(f, "reason")]));
    return status === "active" ? "Account restored." : "Account suspended everywhere in Ziplogistics.";
  });
}

export async function merchantAccess(f: FormData) {
  return act(P, async () => {
    if (str(f, "op") === "end") { await asUser((q) => q("select public.revoke_hq_access($1)", [str(f, "id")])); return "Access ended."; }
    const minutes = Number(str(f, "minutes"));
    await asUser((q) => q("select public.request_hq_access($1, $2, $3)", [str(f, "org"), str(f, "reason"), minutes]));
    return `Access open for ${minutes} minutes. The merchant's audit trail shows it with your reason.`;
  });
}

/** B100: a pricing decision. The person types the version they are switching to, and only a draft of a kind this page lists is accepted. */
export async function activatePolicy(f: FormData) {
  return act(P, async () => {
    const id = str(f, "id");
    return asUser(async (q) => {
      const [p] = await q<{ version: string; kind: string; params: unknown }>("select version, kind, params from public.pricing_policies where id = $1 and status = 'draft' and kind in ('merchant_pricing','courier_compensation','return_billing')", [id]);
      if (!p) throw new Error("That draft is no longer available.");
      if (str(f, "confirm") !== p.version) throw new Error(`Type ${p.version} exactly to switch to it.`);
      if (p.kind !== "return_billing") {
        const now = await q<{ version: string; kind: string; params: unknown }>("select version, kind, params from public.pricing_policies where status = 'active' and kind in ('merchant_pricing','courier_compensation')");
        const after = (kind: string) => (p.kind === kind ? p : now.find((x) => x.kind === kind)!);
        if (holdsEverySingle(policySamples(after("merchant_pricing"), after("courier_compensation"))) && f.get("understood") !== "on")
          throw new Error("With this version every single delivery would be held. Tick the box to confirm you want that.");
      }
      await q("select public.activate_pricing_policy($1)", [id]);
      return `${p.version} is now in force for new quotes and offers.`;
    });
  });
}

export async function targets(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.set_founder_targets($1, $2)", [cents(f, "income"), cents(f, "reserve")])); return "Targets saved."; });
}

export async function aiBudget(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.set_inference_budget(current_date, $1)", [cents(f, "budget")]));
    return "AI budget saved for this month.";
  });
}

export async function rateLimit(f: FormData) {
  return act(P, async () => {
    const max = Number(str(f, "max")), seconds = Number(str(f, "seconds"));
    if (!Number.isInteger(max) || !Number.isInteger(seconds) || max < 1 || seconds < 1) throw new Error("Enter whole numbers above zero.");
    await asUser((q) => q("select public.set_rate_limit($1, $2, $3, $4)", [str(f, "scope"), max, seconds, str(f, "reason")]));
    return "Limit changed.";
  });
}

/** B106-B115: a switch whose connection is not set up cannot be turned on; turning off always works. */
export async function toggle(f: FormData) {
  return act(P, async () => {
    const key = str(f, "key") as SwitchKey, on = str(f, "on") === "yes";
    if (!Object.hasOwn(SWITCHES, key)) throw new Error("Choose a switch.");
    const missing = on ? switchMissing(key) : [];
    if (missing.length) throw new Error(`${SWITCHES[key].name} is not connected yet. Missing: ${missing.join(", ")}.`);
    await asUser((q) => q("select public.set_switch($1, $2, $3)", [key, on, str(f, "reason")]));
    return `${SWITCHES[key].name} turned ${on ? "on" : "off"}.`;
  });
}

export async function dispatchLimits(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.set_dispatch_limits($1, $2)", [JSON.stringify({ from: str(f, "from"), until: str(f, "until"), max_offers_per_hour: num(f, "per_hour"), max_open_offers: num(f, "open"), max_pay_cents: cents(f, "pay") }), str(f, "reason")]));
    return "Limits saved.";
  });
}

export async function promiseRate(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.set_promise($1, $2)", [num(f, "per_hour"), str(f, "reason")])); return "Saved. New bookings use it at once."; });
}

/** B128: percent on the screen, basis points in the database. */
export async function timePrices(f: FormData) {
  return act(P, async () => {
    const pct = (k: string) => Math.round((num(f, k) ?? 0) * 100);
    await asUser((q) => q("select public.set_time_prices($1, $2)", [JSON.stringify({ wide_off_bps: pct("wide"), tight_add_bps: pct("tight"), busy_add_bps: pct("busy"), busy_from_pct: num(f, "from") }), str(f, "reason")]));
    return "Saved. New quotes use it at once; quotes already given stay.";
  });
}

export async function intakeLimits(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.set_intake_limits($1, $2)", [JSON.stringify({ max_orders_per_day: num(f, "orders"), max_waiting: num(f, "waiting"), max_late: num(f, "late") }), str(f, "reason")])); return "Limits saved."; });
}

export async function alertContact(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.set_alert_contact($1, $2)", [str(f, "email"), str(f, "phone")])); return "On-call contact saved."; });
}

export async function testMessage() {
  return act(P, async () => {
    const n = await asUser(async (q) => (await q<{ n: number }>("select public.queue_test_message() n"))[0]!.n);
    if (!n) throw new Error("Save an on-call contact first, or wait a minute between tests.");
    return "Test message queued. It should arrive within a minute.";
  });
}
