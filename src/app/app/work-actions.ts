"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { nextChicago } from "@/lib/time";

type Ended = { routes_left: number; dispatchers_left: number; couriers_working: number };
const back = (f: FormData) => (str(f, "back") === "/app/ops" ? "/app/ops" : "/app/courier");
const clock = (d: Date) => d.toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });

export async function startWork(f: FormData) {
  return act(back(f), async () => {
    const until = await asUser(async (q) => (await q<{ u: Date }>("select public.start_work($1, $2) u", [str(f, "kind"), nextChicago(str(f, "until"))]))[0]!.u);
    return `You are working until ${clock(until)}.`;
  });
}
export async function endWork(f: FormData) {
  return act(back(f), async () => {
    const kind = str(f, "kind"), r = await asUser(async (q) => (await q<{ r: Ended }>("select public.end_work($1) r", [kind]))[0]!.r);
    if (kind === "courier") return r.routes_left ? `Your hours have ended. Please finish the ${r.routes_left === 1 ? "route" : `${r.routes_left} routes`} you accepted; no new ones come.` : "Your hours have ended. No new offers come until you start again.";
    return r.dispatchers_left || !r.couriers_working ? "Your dispatch hours have ended." : `Your dispatch hours have ended. Nobody is on dispatch now, and ${r.couriers_working} courier(s) are still working.`;
  });
}
export async function endCourierHours(f: FormData) {
  return act("/app/ops", async () => {
    const r = await asUser(async (q) => (await q<{ r: Ended }>("select public.end_courier_work($1, $2) r", [str(f, "user"), str(f, "reason")]))[0]!.r);
    return `Hours ended.${r.routes_left ? " They still finish the route they have." : ""}`;
  });
}
