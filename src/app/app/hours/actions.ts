"use server";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { chicagoLocalToIso } from "@/lib/time";

const back = (f: FormData) => `/app/hours${/^\d{4}-\d{2}-\d{2}$/.test(str(f, "day")) ? `?day=${str(f, "day")}` : ""}`;

export async function openNeeded(f: FormData) {
  return act(back(f), async () => {
    const n = await asUser(async (q) => (await q<{ n: number }>("select public.open_needed_shifts($1::date) n", [str(f, "day")]))[0]!.n);
    return n ? `${n} place(s) opened. Couriers see them on their page.` : "Nothing to open: enough couriers or open places for this day.";
  });
}
export async function openShift(f: FormData) {
  return act(back(f), async () => {
    await asUser((q) => q("select public.open_courier_shift($1, $2, $3)", [chicagoLocalToIso(`${str(f, "day")}T${str(f, "from")}`), chicagoLocalToIso(`${str(f, "day")}T${str(f, "until")}`), num(f, "places")]));
    return "Shift opened. Couriers see it on their page.";
  });
}
export async function closeShift(f: FormData) {
  return act(back(f), async () => { await asUser((q) => q("select public.close_courier_shift($1)", [str(f, "id")])); return "Shift closed. Couriers who took it keep their hours."; });
}
