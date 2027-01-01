"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

/** B98: the name and phone number other people see. Both are needed before onboarding counts as complete. */
export async function saveProfile(f: FormData) {
  return act("/app/account", async () => {
    const name = str(f, "display_name"), phone = str(f, "phone");
    if (!name || name.length > 120) throw new Error("Enter your name (up to 120 characters).");
    if (!/^\+?[0-9 ()-]{7,20}$/.test(phone)) throw new Error("Enter a phone number, for example +1 210 555 0142.");
    await asUser(async (q) => { await q("select public.update_my_profile($1, $2, null)", [name, phone]); await q("select public.complete_onboarding()"); });
    return "Profile saved.";
  });
}
