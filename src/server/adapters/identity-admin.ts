import type { Q } from "@/server/db";

/**
 * B81 (L20) identity-provider account deletion, used only by the erasure lifecycle after a human approved the request.
 *  - local:    the local synthetic identity store (scrubs the sign-in email; refused by SQL where a hosted provider schema exists)
 *  - supabase: GoTrue admin API with the server-only service-role key; soft delete keeps the user id so ledger, audit and
 *              custody references stay intact while the provider removes the identity. NOT exercised against a hosted
 *              project (BLK-001): verified only against a recorded-contract fake.
 */
export interface IdentityAdmin {
  readonly id: "local" | "supabase";
  deleteUser(userId: string, svc: Q): Promise<string>;
}

export class LocalIdentityAdmin implements IdentityAdmin {
  readonly id = "local" as const;
  async deleteUser(userId: string, svc: Q) {
    const [r] = await svc<{ o: string }>("select public.erase_local_identity($1) o", [userId]);
    return r!.o;
  }
}

type Fetch = typeof fetch;
export class SupabaseIdentityAdmin implements IdentityAdmin {
  readonly id = "supabase" as const;
  constructor(private url: string, private serviceKey: string, private fetchImpl: Fetch = fetch, private timeoutMs = 8000) {
    if (!url || !serviceKey) throw new Error("Provider account deletion requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (server-only).");
  }
  async deleteUser(userId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("invalid user id");
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url.replace(/\/+$/, "")}/auth/v1/admin/users/${userId}`, {
        method: "DELETE", signal: AbortSignal.timeout(this.timeoutMs), body: JSON.stringify({ should_soft_delete: true }),
        headers: { apikey: this.serviceKey, authorization: `Bearer ${this.serviceKey}`, "content-type": "application/json" },
      });
    } catch (e) {
      throw new Error(`identity provider unreachable (${e instanceof Error ? e.name : "error"})`);
    }
    if (res.status === 404) return "provider account not found (already deleted)";
    if (!res.ok) throw new Error(`identity provider refused deletion (${res.status})`);   // never echo the body: it can carry PII
    return "provider account soft-deleted";
  }
}

export function identityAdminFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl?: Fetch): IdentityAdmin {
  const mode = env.AUTH_MODE;
  if (mode === "local") return new LocalIdentityAdmin();
  if (mode === "supabase") return new SupabaseIdentityAdmin(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_ROLE_KEY ?? "", fetchImpl);
  throw new Error(`AUTH_MODE ${mode ?? "(unset)"} is not one of local | supabase`);
}
