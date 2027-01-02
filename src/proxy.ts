import { NextResponse, type NextRequest } from "next/server";
import { buildCsp } from "./server/csp";

// Forwards the request path (for the workspace route guard in app/app/layout.tsx) and a correlation id
// (honoured if well-formed, generated otherwise) to server code, and echoes the correlation id to the client.
const CID = /^[A-Za-z0-9._-]{8,80}$/;
export function proxy(req: NextRequest) {
  const incoming = req.headers.get("x-correlation-id");
  const cid = incoming && CID.test(incoming) ? incoming : crypto.randomUUID();
  // B42: a fresh nonce per request; Next applies it to its own scripts when it sees the CSP on the request
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const csp = buildCsp(nonce);
  const headers = new Headers(req.headers);
  headers.set("x-rg-pathname", req.nextUrl.pathname);
  headers.set("x-correlation-id", cid);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("x-correlation-id", cid);
  res.headers.set("content-security-policy", csp);
  return res;
}
// Every document and API route; static assets are served without the proxy (they carry the static headers from next.config).
export const config = { matcher: ["/((?!_next/static|_next/image|icon.svg|apple-icon.png|manifest.webmanifest|sw.js|map/).*)"] };
