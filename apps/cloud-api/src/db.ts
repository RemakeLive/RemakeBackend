import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { withTimeout } from "./timeout";
export { withTimeout };

export interface Readiness {
  ready: () => Promise<boolean>;
  close: () => Promise<void>;
}

/** `sqlite:cloud.db` and `sqlite:///abs/path.db`; `sqlite::memory:` also works. */
export function sqlitePathFromUrl(url: string): string {
  if (url === "sqlite::memory:") return ":memory:";
  if (url.startsWith("sqlite:///")) return url.slice("sqlite://".length);
  if (url.startsWith("sqlite://")) return url.slice("sqlite://".length);
  if (url.startsWith("sqlite:")) return url.slice("sqlite:".length);
  throw new Error("only sqlite DATABASE_URL is supported");
}

export function createDb(databaseUrl: string) {
  const client = new Database(sqlitePathFromUrl(databaseUrl), { create: true });
  client.exec("PRAGMA journal_mode = WAL");
  client.exec("PRAGMA foreign_keys = ON");
  return { client, db: drizzle(client) };
}

/**
 * Mirrors the SQLite branch of crates/cloud-api/src/readiness.rs: the
 * 0020 migration is applied and the auth tables exist. Per-table column
 * checks land with each domain slice.
 */
export function checkSqliteReadiness(client: Database): boolean {
  try {
    const applied = client
      .query("SELECT EXISTS(SELECT 1 FROM cloud_sqlite_migrations WHERE name = ?)")
      .get("0020_library_digest_repairs") as Record<string, number> | null;
    const tableCount = (name: string) =>
      (
        client
          .query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(name) as { n: number } | null
      )?.n;
    return applied !== null && Object.values(applied)[0] === 1 && tableCount("user") === 1 && tableCount("_better_auth_kv") === 1;
  } catch {
    return false;
  }
}

export function createReadiness(databaseUrl: string): Readiness {
  let client: Database | null = null;
  try {
    client = new Database(sqlitePathFromUrl(databaseUrl), { readonly: true });
  } catch {
    client = null;
  }
  return {
    ready: async () => client !== null && checkSqliteReadiness(client),
    close: async () => {
      client?.close();
      client = null;
    },
  };
}
