import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Signed session tokens (HMAC-SHA256). Pure functions; cookie handling lives in auth.ts. */
export const SessionClaims = z.object({
  // Postgres uuid shape (synthetic fixture ids are not RFC 4122 variant, so z.uuid() would reject them).
  sub: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  email: z.string().email(),
  aal: z.enum(["aal1", "aal2"]),
  exp: z.number().int(),
  mode: z.enum(["local", "supabase"]),
});
export type SessionClaims = z.infer<typeof SessionClaims>;

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function assertSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET must be set (>= 32 chars)");
  return secret;
}

export function signSession(claims: SessionClaims, secret: string): string {
  const body = b64(JSON.stringify(SessionClaims.parse(claims)));
  const mac = createHmac("sha256", assertSecret(secret)).update(body).digest();
  return `${body}.${b64(mac)}`;
}

export function verifySession(token: string | undefined, secret: string, now = Date.now()): SessionClaims | null {
  if (!token) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", assertSecret(secret)).update(body).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claims = SessionClaims.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}
