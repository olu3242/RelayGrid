"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

export async function saveRun(f: FormData) {
  return act("/app/simulator", async () => {
    const config = JSON.parse(str(f, "config")) as unknown, summary = JSON.parse(str(f, "summary")) as unknown;
    await asUser((q) => q("select public.save_simulation_run($1, $2, $3, 'sim-v1')", [str(f, "name"), JSON.stringify(config), JSON.stringify(summary)]));
    return "Scenario saved (labelled simulated).";
  });
}
