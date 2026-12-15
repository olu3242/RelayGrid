"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

const orNull = (f: FormData, k: string) => str(f, k) || null;

export async function setStatus(f: FormData) {
  return act("/app/readiness", async () => {
    const exp = orNull(f, "expires");
    await asUser((q) => q("select public.record_readiness_evidence($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9)", [
      str(f, "code"), str(f, "status"), orNull(f, "evidence"), orNull(f, "ref"), orNull(f, "environment"), orNull(f, "commit"),
      orNull(f, "scope"), exp ? `${exp}T23:59:59Z` : null, orNull(f, "corrective")]));
    return `${str(f, "code")} set to ${str(f, "status")} (audited).`;
  });
}

export async function decideGate(f: FormData) {
  return act("/app/readiness", async () => {
    await asUser((q) => q("select public.record_gate_decision($1, $2, $3, $4)", [str(f, "gate"), str(f, "decision"), str(f, "rationale"), orNull(f, "commit")]));
    return `${str(f, "gate")}: ${str(f, "decision")} recorded (audited).`;
  });
}
