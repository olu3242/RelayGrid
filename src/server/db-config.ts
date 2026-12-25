import { isIP } from "node:net";
import pg from "pg";

/** True when pg would connect to this machine (unix socket or loopback). Asks pg itself, so ?host= and PGHOST count too. */
export function isLoopbackDatabase(connectionString: string): boolean {
  let host: string;
  try { host = new pg.Client({ connectionString }).host; } catch { return false; }
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h.startsWith("/") || h === "localhost" || h === "::1" || (isIP(h) === 4 && h.startsWith("127."));
}

/**
 * Connection settings for a database. Anything not on this machine must use TLS with the server certificate verified:
 * without ssl settings pg connects in plaintext, and `sslmode=no-verify` accepts any server. Give the provider's CA as PEM text
 * in DATABASE_CA_CERT (hosts without a persistent disk), or put sslmode=verify-full in the URL.
 */
export function databaseConfig(connectionString: string, caCert?: string): pg.ClientConfig {
  if (isLoopbackDatabase(connectionString)) return { connectionString };
  let params: URLSearchParams;
  try { params = new URL(connectionString).searchParams; } catch { throw new Error("DATABASE_URL is not a valid connection URL"); }
  const ca = caCert?.replaceAll("\\n", "\n").trim();                    // some secret stores keep newlines escaped
  if (ca) {
    if (!/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(ca)) throw new Error("DATABASE_CA_CERT must be a PEM certificate");
    // pg lets ssl* URL parameters override the ssl option, which would silently drop this certificate
    const clash = [...params.keys()].filter((k) => /^(ssl|uselibpqcompat)/i.test(k));
    if (clash.length) throw new Error(`Remove ${clash.join(", ")} from the database URL: DATABASE_CA_CERT already enforces verified TLS`);
    return { connectionString, ssl: { ca, rejectUnauthorized: true } };
  }
  if (params.getAll("sslmode").join() !== "verify-full" || params.has("ssl") || params.has("uselibpqcompat"))
    throw new Error("A remote database requires verified TLS: set DATABASE_CA_CERT to the provider's CA certificate, or use sslmode=verify-full");
  return { connectionString };
}
