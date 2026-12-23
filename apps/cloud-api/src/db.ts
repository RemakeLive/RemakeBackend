import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { withTimeout } from "./timeout";

export interface Readiness {
  ready: () => Promise<boolean>;
  close: () => Promise<void>;
}

/**
 * Turso (libsql) is the only database. `libsql://…turso.io` in production
 * (authToken from TURSO_AUTH_TOKEN), `file:<path>` or `sqlite:<path>` for a
 * local SQLite file in development — same SQL dialect, no server to run.
 */
export function tursoUrlFromDatabaseUrl(url: string): string {
  if (url.startsWith("sqlite:")) return `file:${url.slice("sqlite:".length)}`;
  return url;
}

export function createDb(databaseUrl: string, authToken?: string): { client: Client; db: LibSQLDatabase } {
  const client = createClient({ url: tursoUrlFromDatabaseUrl(databaseUrl), authToken });
  return { client, db: drizzle(client) };
}

export async function checkReadiness(client: Client): Promise<boolean> {
  try {
    const applied = await client.execute({
      sql: "SELECT EXISTS(SELECT 1 FROM cloud_sqlite_migrations WHERE name = '0002_workspace') AS ok",
      args: [],
    });
    if (applied.rows[0]?.ok !== 1) return false;
    const tables = await client.execute({
      sql: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('users','sessions','cloud_workspace_cursors','cloud_workspace_records','cloud_workspace_changes','cloud_library_documents','cloud_library_versions','cloud_backups','cloud_account_roles')",
      args: [],
    });
    return tables.rows[0]?.n === 9;
  } catch {
    return false;
  }
}

/**
 * Mirrors the SQLite branch of crates/cloud-api/src/readiness.rs. The client
 * connects lazily, so constructing readiness never touches the network.
 */
export function createReadiness(databaseUrl: string, authToken?: string): Readiness {
  const client = createClient({ url: tursoUrlFromDatabaseUrl(databaseUrl), authToken });
  return {
    ready: () => checkReadiness(client),
    close: async () => client.close(),
  };
}

export { withTimeout };
