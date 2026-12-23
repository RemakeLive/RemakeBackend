import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/**
 * Drizzle schema mirroring the Rust SQLite stores: the migration ledger
 * (sqlite_local.rs) and the workspace tables (sqlite_workspace.rs), plus the
 * user/session tables the native Bearer flow needs. DDL lives in migrate.ts
 * with the exact Rust CREATE TABLE statements.
 */
export const cloudSqliteMigrations = sqliteTable("cloud_sqlite_migrations", {
  name: text("name").primaryKey(),
  appliedAt: text("applied_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  username: text("username"),
  passwordHash: text("password_hash"),
  plan: text("plan").notNull().default("free"),
});

export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  userId: text("user_id").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const workspaceCursors = sqliteTable("cloud_workspace_cursors", {
  userId: text("user_id").primaryKey(),
  cursor: integer("cursor").notNull().default(0),
  writeEpoch: integer("write_epoch").notNull().default(0),
  writeEpochRequired: integer("write_epoch_required", { mode: "boolean" }).notNull().default(false),
});

export const workspaceRecords = sqliteTable("cloud_workspace_records", {
  userId: text("user_id").notNull(),
  collection: text("collection").notNull(),
  key: text("key").notNull(),
  revision: integer("revision").notNull(),
  value: text("value"),
  deleted: integer("deleted", { mode: "boolean" }).notNull(),
});

export const accountRoles = sqliteTable("cloud_account_roles", {
  userId: text("user_id").notNull(),
  role: text("role").notNull(),
});

export const libraryDocuments = sqliteTable("cloud_library_documents", {
  id: text("id").primaryKey(),
  ownerUserId: text("owner_user_id").notNull(),
  kind: text("kind").notNull(),
  slug: text("slug").notNull(),
  revision: integer("revision").notNull().default(1),
  publishedRevision: integer("published_revision"),
  forkOfDocument: text("fork_of_document"),
  forkOfRevision: integer("fork_of_revision"),
  createdAt: text("created_at").notNull(),
});

export const libraryVersions = sqliteTable("cloud_library_versions", {
  documentId: text("document_id").notNull(),
  revision: integer("revision").notNull(),
  title: text("title").notNull(),
  document: text("document").notNull(),
  sha256: text("sha256").notNull(),
  status: text("status").notNull().default("draft"),
  reviewedBy: text("reviewed_by"),
  reason: text("reason"),
  createdAt: text("created_at").notNull(),
});

export const cloudBackups = sqliteTable("cloud_backups", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  manifest: text("manifest").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  workspaceRecords: integer("workspace_records").notNull().default(0),
  libraryDocuments: integer("library_documents").notNull().default(0),
  mediaDocuments: integer("media_documents").notNull().default(0),
  assets: integer("assets").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

export const workspaceChanges = sqliteTable("cloud_workspace_changes", {
  userId: text("user_id").notNull(),
  cursor: integer("cursor").notNull(),
  collection: text("collection").notNull(),
  key: text("key").notNull(),
  value: text("value"),
  deleted: integer("deleted", { mode: "boolean" }).notNull(),
});
