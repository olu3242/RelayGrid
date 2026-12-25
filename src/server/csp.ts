/**
 * B42 Content-Security-Policy. Scripts run only with the per-request nonce ('strict-dynamic' lets Next's own chunks load);
 * no inline event handlers, no eval in production, no third-party origins, no framing, forms post only to this origin.
 * Styles allow inline attributes (React style props and Next's style tags), which cannot execute code.
 */
export function buildCsp(nonce: string, dev = process.env.NODE_ENV === "development",
  hosted = process.env.APP_ENV === "staging" || process.env.APP_ENV === "production"): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(hosted ? ["upgrade-insecure-requests"] : []),                   // local runs are plain http
  ].join("; ");
}
