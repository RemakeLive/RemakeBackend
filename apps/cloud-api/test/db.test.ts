import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { checkSqliteReadiness, sqlitePathFromUrl } from "../src/db";

describe("sqlitePathFromUrl", () => {
  test("parses the Rust sqlite URL forms", () => {
    expect(sqlitePathFromUrl("sqlite:cloud.db")).toBe("cloud.db");
    expect(sqlitePathFromUrl("sqlite:///tmp/cloud.db")).toBe("/tmp/cloud.db");
    expect(sqlitePathFromUrl("sqlite::memory:")).toBe(":memory:");
    expect(() => sqlitePathFromUrl("postgres://localhost/db")).toThrow("only sqlite");
  });
});

describe("checkSqliteReadiness", () => {
  test("false on an empty database, true once migrated like the Rust store", () => {
    const db = new Database(":memory:");
    expect(checkSqliteReadiness(db)).toBe(false);

    db.exec("CREATE TABLE user (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE _better_auth_kv (storage_key TEXT PRIMARY KEY, value_json TEXT, expires_at TEXT)");
    db.exec("CREATE TABLE cloud_sqlite_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    expect(checkSqliteReadiness(db)).toBe(false);

    db.query("INSERT INTO cloud_sqlite_migrations(name) VALUES(?)").run("0020_library_digest_repairs");
    expect(checkSqliteReadiness(db)).toBe(true);
    db.close();
  });
});
