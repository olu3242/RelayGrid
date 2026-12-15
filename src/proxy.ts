import { NextResponse, type NextRequest } from "next/server";

// Forwards the request path (for the workspace route guard in app/app/layout.tsx) and a correlation id
// (honoured if well-formed, generated otherwise) to server code, and echoes the correlation id to the client.
const CID = /^[A-Za-z0-9._-]{8,80}$/;
export function proxy(req: NextRequest) {
  const incoming = req.headers.get("x-correlation-id");
  const cid = incoming && CID.test(incoming) ? incoming : crypto.randomUUID();
  const headers = new Headers(req.headers);
  headers.set("x-rg-pathname", req.nextUrl.pathname);
  headers.set("x-correlation-id", cid);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("x-correlation-id", cid);
  return res;
}
export const config = { matcher: ["/app/:path*", "/api/:path*", "/auth/:path*"] };
