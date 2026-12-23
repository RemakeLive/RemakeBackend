export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
}

/**
 * Env parsing mirrors the Rust defaults in crates/cloud-api/src/config.rs:
 * PORT alone binds 0.0.0.0:$PORT, otherwise loopback on 3000. The TS backend
 * is SQLite-only: Postgres and libsql URLs are rejected instead of being
 * silently mishandled. Railway-specific validation is not ported yet.
 */
export function parseConfig(env: Record<string, string | undefined>): Config {
  const databaseUrl = env.DATABASE_URL?.trim() || "sqlite:cloud.db";
  if (!databaseUrl.startsWith("sqlite:")) {
    throw new Error("only sqlite DATABASE_URL is supported; the TS backend is SQLite-only");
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
  return { host, port, databaseUrl };
}
