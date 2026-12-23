export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  tursoAuthToken?: string;
}

/**
 * Turso is the default (and only) database for the TS backend: set
 * `DATABASE_URL=libsql://<db>-<org>.turso.io` plus `TURSO_AUTH_TOKEN`, or use
 * a local `file:<path>` / `sqlite:<path>` SQLite file. Postgres URLs are
 * rejected. Host/port defaults mirror the Rust config: PORT alone binds
 * 0.0.0.0:$PORT, otherwise loopback on 3000.
 */
export function parseConfig(env: Record<string, string | undefined>): Config {
  const databaseUrl = env.DATABASE_URL?.trim() || "file:cloud.db";
  if (
    !databaseUrl.startsWith("libsql:") &&
    !databaseUrl.startsWith("file:") &&
    !databaseUrl.startsWith("sqlite:")
  ) {
    throw new Error("only Turso/SQLite DATABASE_URL is supported (libsql://, file:, sqlite:)");
  }
  if (databaseUrl.startsWith("libsql://") && !env.TURSO_AUTH_TOKEN?.trim()) {
    throw new Error("TURSO_AUTH_TOKEN is required when DATABASE_URL uses libsql://");
  }

  const rawPort = env.PORT?.trim();
  let port = 3000;
  if (rawPort) {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("invalid PORT");
    }
  }

  const host = env.HOST?.trim() || (rawPort ? "0.0.0.0" : "127.0.0.1");
  return { host, port, databaseUrl, tursoAuthToken: env.TURSO_AUTH_TOKEN?.trim() || undefined };
}
