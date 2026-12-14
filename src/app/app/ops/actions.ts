"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { withService } from "@/server/db";
import { requirePlatformRole } from "@/server/guards";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { processBatch } from "@/server/worker";
import { recommendRecovery, type ExceptionKind } from "@/domains/recovery/recommend";

const P = "/app/ops";
const OPS = ["owner", "admin", "dispatcher"];

export async function planRoutes(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const startIn = Math.min(Math.max(Number(str(f, "start_in") || 60), 15), 24 * 60);
    const r = await withService(actor, (q) => planTerritory(q, str(f, "territory"), new Date(Date.now() + startIn * 60000)));
    return `Planned ${r.created.length} route(s) covering ${r.created.reduce((s, x) => s + x.orders, 0)} order(s).${r.unroutable.length ? ` ${r.unroutable.length} order(s) could not be routed under hard constraints.` : ""}`;
  });
}

export async function dispatch(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const r = await withService(actor, (q) => dispatchRoute(q, str(f, "route"), 2));
    if (!r.offers.length) return `No eligible courier: ${r.ranked.map((c) => `${c.userId.slice(0, 8)} — ${c.exclusions.join(", ")}`).join(" | ") || "no couriers"}`;
    return `Offered to ${r.offers.length} courier(s) at ${r.offers.map((o) => `$${(o.payCents / 100).toFixed(2)}`).join(", ")} guaranteed (simulation dispatch).`;
  });
}

export async function housekeeping(f: FormData) {
  return act(P, async () => {
    const actor = await requirePlatformRole(OPS);
    const what = str(f, "what");
    if (what === "worker") {
      const r = await processBatch(100);
      return `Event queue: ${r.done} processed, ${r.failed} failed (retried with backoff).`;
    }
    const n = await withService(actor, async (q) => {
      if (what === "expire") return (await q<{ n: number }>("select public.expire_offers() n"))[0]!.n;
      if (what === "late") return (await q<{ n: number }>("select public.detect_late_deliveries() n"))[0]!.n;
      if (what === "recurring") return (await q<{ n: number }>("select public.generate_recurring_orders((now() at time zone 'America/Chicago')::date) n"))[0]!.n;
      throw new Error("unknown task");
    });
    return `${what}: ${n} affected.`;
  });
}

/** Failed-order disposition: start a return to the merchant, or re-plan for another attempt. */
export async function disposeFailed(f: FormData) {
  return act(P, async () => {
    const to = str(f, "to");
    if (!["return_required", "planned"].includes(to)) throw new Error("Unsupported disposition.");
    await asUser((q) => q("select public.transition_order($1, $2, $3)", [str(f, "order"), to, str(f, "reason") || null]));
    return to === "return_required" ? "Return started; the courier brings the package back to the merchant." : "Order re-planned for another attempt.";
  });
}

export async function exceptionAction(f: FormData) {
  return act(P, async () => {
    const id = str(f, "id"), op = str(f, "op");
    if (op === "recommend") {
      const actor = await requirePlatformRole(OPS);
      await withService(actor, async (q) => {
        const [x] = await q<{ kind: ExceptionKind; retry_count: number }>("select kind, retry_count from public.exceptions where id = $1", [id]);
        if (!x) throw new Error("Exception not found.");
        await q("select public.set_exception_recommendations($1, $2)", [id, JSON.stringify(recommendRecovery(x.kind, { retryCount: x.retry_count, maxRetries: 2 }))]);
      });
      return "Recommendations attached (proposals only — operators decide).";
    }
    await asUser(async (q) => {
      if (op === "ack") await q("select public.acknowledge_exception($1)", [id]);
      else if (op === "resolve") await q("select public.resolve_exception($1, $2, $3, '{}'::jsonb)", [id, str(f, "root_cause"), str(f, "resolution")]);
      else if (op === "attempt") await q("select public.record_recovery_attempt($1, $2, $3, $4)", [id, str(f, "action"), str(f, "succeeded") === "yes", str(f, "note") || null]);
      else throw new Error("unknown operation");
    });
    return `Exception ${op} recorded.`;
  });
}
