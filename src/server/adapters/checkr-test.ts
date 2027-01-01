import { createHmac, timingSafeEqual } from "node:crypto";
import { basic, callProvider, providerUrl, type Env, type FetchLike } from "./provider-http";
import type { WebhookCheck } from "./payments";
import type { TestEvent } from "./stripe-test";

/**
 * B112: Checkr's test environment only. The address is fixed to it, so a production report cannot be ordered. The applicant
 * sent is made up (the test environment is not a place for a courier's identity); the result never counts as a real check.
 */
export const CHECKR_ENV = ["CHECKR_TEST_API_KEY", "CHECKR_TEST_PACKAGE"];
export function checkrTestFromEnv(env: Env = process.env, fetcher?: FetchLike): CheckrTest | null {
  if (!env.CHECKR_TEST_API_KEY) return null;
  if (!env.CHECKR_TEST_PACKAGE) throw new Error("CHECKR_TEST_PACKAGE is missing");
  return new CheckrTest(env.CHECKR_TEST_API_KEY, env.CHECKR_TEST_PACKAGE, providerUrl(env, "CHECKR_API_URL", "https://api.checkr-staging.com"), fetcher);
}
export class CheckrTest {
  constructor(private key: string, private pkg: string, private url: string, private fetcher?: FetchLike) {}
  private post(path: string, body: object, idem: string) {
    return callProvider("the screening provider", `${this.url}/v1/${path}`, { method: "POST", body: JSON.stringify(body),
      headers: { authorization: basic(this.key), "content-type": "application/json", "idempotency-key": idem } }, this.fetcher);
  }
  async candidate(checkId: string) {
    return String((await this.post("candidates", { email: `applicant-${checkId.slice(0, 8)}@example.com`, custom_id: checkId, work_locations: [{ country: "US", state: "TX", city: "San Antonio" }] }, `candidate:${checkId}`)).id);
  }
  async invite(candidate: string) {
    return String((await this.post("invitations", { candidate_id: candidate, package: this.pkg, work_locations: [{ country: "US", state: "TX", city: "San Antonio" }] }, `invitation:${candidate}`)).invitation_url);
  }
}
/** Checkr signs the body with the account's own API key. */
export function verifyCheckrSignature(body: string, header: string | null, key: string | undefined): WebhookCheck {
  if (!key) return { ok: false, reason: "missing_secret" };
  if (!/^[0-9a-f]{64}$/.test(header ?? "")) return { ok: false, reason: "malformed" };
  return timingSafeEqual(Buffer.from(header!, "hex"), createHmac("sha256", key).update(body).digest()) ? { ok: true } : { ok: false, reason: "bad_signature" };
}
export function readCheckrEvent(e: { id: string; type: string; data: { object: { candidate_id?: string; result?: string | null } } }): TestEvent | null {
  const { candidate_id: ref, result } = e.data.object;
  return e.type === "report.completed" && ref && result ? { provider: "checkr_test", id: e.id, type: e.type, kind: "screening", ref, result } : null;
}
