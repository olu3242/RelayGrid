import type { Q } from "../db";
import { alreadyAsked, dispatchRoute, planTerritory } from "./operations";
import { describeDispatch, describePlan } from "./agent-execution";

export interface AgentAction { id: string; agent_code: string; kind: string; subject: string; title: string; reason: string; body: string | null; status: string; result: string | null; created_at: Date; decided_at: Date | null; who: string | null }
export const actions = (q: Q, pending: boolean) => q<AgentAction>(
  `select id::text, agent_code, kind, subject, title, reason, body, status, result, created_at, decided_at, public.person_name(decided_by) who from public.agent_actions
    where kind <> 'briefing' and ${pending ? "status = 'pending' and expires_at > now()" : "status <> 'pending'"} order by created_at desc limit 20`);

/** A person said yes: the same service and the same database checks as the button on the Operations page, in one transaction as that person. */
export async function carryOut(q: Q, id: string): Promise<string> {
  const a = (await q<{ a: { kind: string; subject: string } }>("select public.begin_agent_action($1) a", [id]))[0]!.a;
  const finish = (done: boolean, result: string) => q("select public.finish_agent_action($1, $2, $3)", [id, done ? "done" : "nothing_to_do", result]).then(() => result);
  if (a.kind === "plan_area") {
    const r = await planTerritory(q, a.subject, new Date(Date.now() + 60 * 60_000));
    return finish(r.created.length > 0, describePlan(r));
  }
  if (a.kind === "offer_route") {
    const [route] = await q<{ status: string }>("select status from public.routes where id::text = $1", [a.subject]);
    if (!route || !["planned", "offered"].includes(route.status)) return finish(false, `Nothing to do: the route is already ${route?.status.replaceAll("_", " ") ?? "gone"}.`);
    const r = await dispatchRoute(q, a.subject, 1, 10, { skip: await alreadyAsked(q, a.subject) });
    return finish(r.offers.length > 0, describeDispatch(r));
  }
  throw new Error("Send this reply from the Operations page.");
}
