import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/**
 * Migration ledger, identical to the Rust SQLite store
 * (crates/cloud-persistence/src/sqlite_local.rs). Domain tables are added
 * here slice by slice as their Rust `sqlite_*` CREATE TABLE statements are
 * ported; Drizzle schema is the source of truth, there is no Postgres DDL.
 */
export const cloudSqliteMigrations = sqliteTable("cloud_sqlite_migrations", {
  name: text("name").primaryKey(),
  appliedAt: text("applied_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});
