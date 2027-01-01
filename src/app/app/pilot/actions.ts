"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

/** B134: the day's decision. A no-go pauses new orders; what is booked goes on. */
export async function decideDay(f: FormData) {
  return act("/app/pilot", async () => {
    const go = str(f, "decision") === "go";
    await asUser((q) => q("select public.decide_pilot_day($1, $2)", [go, str(f, "note")]));
    return go ? "Today is a go." : "Today is a no-go. New orders are paused; booked ones go on.";
  });
}
