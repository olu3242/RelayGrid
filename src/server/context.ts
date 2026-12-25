import { AsyncLocalStorage } from "node:async_hooks";

/**
 * B39 request context. A correlation id travels with a unit of work: the proxy assigns one per request (x-correlation-id),
 * the worker re-establishes an outbox event's id while handling it, and every database transaction started inside sets it
 * as `app.correlation_id` (stamped on audit, order events and outbox rows). Log lines pick it up automatically.
 */
export const CORRELATION = /^[A-Za-z0-9._-]{8,80}$/;
const als = new AsyncLocalStorage<{ correlationId: string }>();

export function withCorrelation<T>(cid: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  return cid && CORRELATION.test(cid) ? als.run({ correlationId: cid }, fn) : fn();
}

/** The id in scope synchronously (worker events, explicit scopes). */
export const scopedCorrelation = (): string | null => als.getStore()?.correlationId ?? null;

/**
 * The id for a database transaction: an explicit scope first, else the current request's header. Outside a request
 * (worker, scripts, tests) and during `next build` there is no request, and nothing is read.
 */
export async function currentCorrelation(): Promise<string | null> {
  const scoped = scopedCorrelation();
  if (scoped) return scoped;
  if (!process.env.NEXT_RUNTIME || process.env.NEXT_PHASE === "phase-production-build") return null;
  try {
    const { headers } = await import("next/headers");
    const v = (await headers()).get("x-correlation-id");
    return v && CORRELATION.test(v) ? v : null;
  } catch {
    return null;                                                           // not in a request scope
  }
}
