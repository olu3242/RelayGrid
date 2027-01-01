import type { Q } from "../db";
import { alreadyAsked, dispatchRoute, planTerritory } from "./operations";

/**
 * B105: carry out a suggestion a person has accepted. Only dispatch and planning qualify (begin_agent_execution refuses the
 * rest), and the work goes through the same services and database checks as the buttons on the Operations page. Everything
 * happens in one transaction as that person: if it fails, the acceptance is undone too and the suggestion stays.
 */
export async function executeSuggestion(q: Q, run: string): Promise<string> {
  const [{ b } = { b: null }] = await q<{ b: { action: string; subject: string } }>("select public.begin_agent_execution($1) b", [run]);
  if (!b) throw new Error("Suggestion not found.");
  const finish = (status: "succeeded" | "superseded", action: string, ref: string, result: object) =>
    q("select public.finish_agent_execution($1, $2, $3, $4, $5)", [run, status, action, ref, JSON.stringify(result)]);

  if (b.action === "dispatch.recommend") {
    const [route] = await q<{ status: string }>("select status from public.routes where id = $1", [b.subject]);
    if (!route || !["planned", "offered"].includes(route.status)) {
      await finish("superseded", "dispatch_route", b.subject, { route_status: route?.status ?? "gone" });
      return `Nothing to do: the route is already ${route?.status ?? "gone"}.`;
    }
    const r = await dispatchRoute(q, b.subject, 1, 10, { skip: await alreadyAsked(q, b.subject) });
    if (r.offers.length) await finish("succeeded", "dispatch_route", b.subject, { offers: r.offers });
    return describeDispatch(r);
  }

  const [order] = await q<{ territory: string | null; waiting: boolean }>(
    "select territory_id::text territory, (status = 'ready_for_pickup' and route_id is null) waiting from public.delivery_orders where id::text = $1", [b.subject]);
  if (!order?.waiting || !order.territory) {
    await finish("superseded", "plan_territory", b.subject, {});
    return "Nothing to do: that order is already planned.";
  }
  const r = await planTerritory(q, order.territory, new Date(Date.now() + 60 * 60_000));
  if (r.created.length) await finish("succeeded", "plan_territory", order.territory, { routes: r.created.map((x) => x.routeId) });
  return describePlan(r);
}

export const describePlan = (r: Awaited<ReturnType<typeof planTerritory>>) =>
  `Planned ${r.created.length} route(s) covering ${r.created.reduce((s, x) => s + x.orders, 0)} order(s).${r.unroutable.length ? ` ${r.unroutable.length} order(s) could not be routed under hard constraints.` : ""}`;

export function describeDispatch(r: Awaited<ReturnType<typeof dispatchRoute>>): string {
  if (r.routingConfidence.status === "hold")
    return `Held — routing confidence: ${r.routingConfidence.reasons.join("; ")}${r.routingConfidence.refreshed ? " (re-measured, still held)" : ""}. Pay basis is never lowered; re-measure or replan before offering.`;
  // before the economics: with nobody to ask, those are only an estimate and not the reason
  if (!r.ranked.some((c) => c.eligible)) {
    const why = [...new Set(r.ranked.flatMap((c) => c.exclusions))].slice(0, 4).join("; ");
    return `Nobody can take this route right now (${why || "no couriers yet"}). It stays here until someone can.`;
  }
  if (r.economics && r.economics.status !== "approved")
    return `Not offered — route economics ${r.economics.status}: ${r.economics.reasons.join("; ")}. ${r.economics.status === "deferred" ? "Consolidate more orders or re-plan before the start." : "Re-plan or cancel the route."}`;
  return `Offered to ${r.offers.length} courier(s) at ${r.offers.map((o) => `$${(o.payCents / 100).toFixed(2)}`).join(", ")} guaranteed (simulation dispatch).`;
}
