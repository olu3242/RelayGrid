import pg from "pg";
import { databaseConfig, isLoopbackDatabase } from "../../src/server/db-config";

/** A client for an operator command. A remote database needs verified TLS and must be the expected Supabase project. */
export function targetClient(url: string): pg.Client {
  const client = new pg.Client(databaseConfig(url, process.env.DATABASE_CA_CERT));
  if (!isLoopbackDatabase(url)) {
    // direct host: db.<ref>.supabase.co; pooler: user is <role>.<ref>
    const ref = process.env.SUPABASE_EXPECTED_REF;
    if (!ref) throw new Error("SUPABASE_EXPECTED_REF is required, so the wrong project cannot be changed");
    if (client.host !== `db.${ref}.supabase.co` && !(client.host.endsWith(".pooler.supabase.com") && client.user?.endsWith(`.${ref}`)))
      throw new Error(`the database URL is not project ${ref}`);
  }
  return client;
}
