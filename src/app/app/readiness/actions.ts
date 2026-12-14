"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

export async function setStatus(f: FormData) {
  return act("/app/readiness", async () => {
    await asUser((q) => q("select public.set_readiness_status($1, $2, $3, $4)", [str(f, "code"), str(f, "status"), str(f, "evidence") || null, str(f, "ref") || null]));
    return `${str(f, "code")} set to ${str(f, "status")} (audited).`;
  });
}
