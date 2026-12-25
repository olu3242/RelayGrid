import { NextResponse } from "next/server";

/**
 * Redirect within this site from a route handler. The Location is relative on purpose: behind a proxy the request's own origin can be
 * an internal host name, and a redirect there loses the session cookie that was just set. Cookies set through next/headers are kept.
 */
export function redirectLocal(path: string, headers: Record<string, string> = {}) {
  if (!/^\/(?![/\\])/.test(path)) throw new Error("local path required");
  return new NextResponse(null, { status: 303, headers: { "cache-control": "no-store", ...headers, location: path } });
}
