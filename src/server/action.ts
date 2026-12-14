import { redirect } from "next/navigation";
import { dbErrorMessage } from "./db";
import { withFlash } from "../lib/flash";

/**
 * Server-action wrapper: run, then redirect back with a flash message. Errors surface the guard's real message
 * (never a fake success). `redirect` is called outside try/catch so Next's control-flow throw is not swallowed.
 */
export async function act(path: string, fn: () => Promise<string | void>): Promise<never> {
  let msg: string | void;
  try {
    msg = await fn();
  } catch (e) {
    redirect(withFlash(path, "error", dbErrorMessage(e)));
  }
  redirect(withFlash(path, "ok", msg || "Done."));
}

export const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v.trim() : "";
};
export const num = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === "" ? null : Number(v);
};
