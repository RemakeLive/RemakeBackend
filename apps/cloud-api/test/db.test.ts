import { describe, expect, test } from "bun:test";
import { checkReadiness, createDb, tursoUrlFromDatabaseUrl } from "../src/db";

describe("tursoUrlFromDatabaseUrl", () => {
  test("maps sqlite paths to libsql file urls and passes turso through", () => {
    expect(tursoUrlFromDatabaseUrl("sqlite:cloud.db")).toBe("file:cloud.db");
    expect(tursoUrlFromDatabaseUrl("file:cloud.db")).toBe("file:cloud.db");
    expect(tursoUrlFromDatabaseUrl("libsql://db-org.turso.io")).toBe("libsql://db-org.turso.io");
  });
});

describe("checkReadiness", () => {
  test("false on an empty database, true once migrated like the Rust store", async () => {
    const { client } = createDb(":memory:");
    expect(await checkReadiness(client)).toBe(false);

    for (const t of ["users", "sessions", "cloud_workspace_cursors", "cloud_workspace_records", "cloud_workspace_changes", "cloud_library_documents", "cloud_library_versions", "cloud_backups", "cloud_account_roles"]) {
      await client.execute(`CREATE TABLE ${t} (id TEXT PRIMARY KEY)`);
    }
    await client.execute(
      "CREATE TABLE cloud_sqlite_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    expect(await checkReadiness(client)).toBe(false);

    await client.execute({
      sql: "INSERT INTO cloud_sqlite_migrations(name) VALUES(?)",
      args: ["0002_workspace"],
    });
    expect(await checkReadiness(client)).toBe(true);
    client.close();
  });
});
