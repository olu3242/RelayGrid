import { afterEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { databaseConfig } from "@/server/db-config";

const PEM = "-----BEGIN CERTIFICATE-----\nMIIBsynthetic\n-----END CERTIFICATE-----";
const HOSTED = "postgresql://postgres.abc:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres";
afterEach(() => vi.unstubAllEnvs());

describe("databaseConfig: remote databases need verified TLS", () => {
  it("leaves a database on this machine alone", () => {
    expect(databaseConfig("postgresql://postgres@localhost/d?host=/tmp/x")).toEqual({ connectionString: "postgresql://postgres@localhost/d?host=/tmp/x" });
  });
  it("refuses plaintext and unverified TLS", () => {
    for (const s of ["", "?sslmode=disable", "?sslmode=require", "?sslmode=no-verify", "?sslmode=verify-full&sslmode=disable", "?sslmode=verify-full&ssl=0", "?sslmode=verify-full&uselibpqcompat=true"])
      expect(() => databaseConfig(HOSTED + s), s).toThrow(/requires verified TLS/);
  });
  it("uses the CA certificate, including one stored with escaped newlines, and pg really applies it", () => {
    for (const ca of [PEM, PEM.replaceAll("\n", "\\n")]) {
      const c = databaseConfig(HOSTED, ca);
      expect(c.ssl).toEqual({ ca: PEM, rejectUnauthorized: true });
      expect((new pg.Client(c) as unknown as { ssl: unknown }).ssl).toMatchObject({ ca: PEM, rejectUnauthorized: true });
    }
  });
  it("refuses URL parameters that would override the certificate, and a certificate that is not PEM", () => {
    expect(() => databaseConfig(HOSTED + "?sslmode=no-verify", PEM)).toThrow(/Remove sslmode/);
    expect(() => databaseConfig(HOSTED, "/path/to/ca.crt")).toThrow(/PEM certificate/);
  });
  it("accepts sslmode=verify-full, which pg verifies", () => {
    const c = databaseConfig(HOSTED + "?sslmode=verify-full");
    expect((new pg.Client(c) as unknown as { ssl: { rejectUnauthorized?: boolean } }).ssl?.rejectUnauthorized).not.toBe(false);
  });
});
