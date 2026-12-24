import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import {
  migrateHistory,
  projectedUser,
  projectedId,
  completeHistory,
} from "./history";
import { create, ready } from "./app";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connectLocal } from "./local";
test("sqlite_auth_user_projection_round_trips_better_auth_shape", () => {
  const db = new Database();
  try {
    migrateHistory(db, 12);
    db.run(
      `INSERT INTO "user"(id,email,name,email_verified,image,additional_fields) VALUES('u','u@example.test','User',1,NULL,'{"x":1}')`,
    );
    expect(projectedId(db, "u@example.test")).toBe("u");
    const row = projectedUser(db, "u")!;
    expect(row.email).toBe("u@example.test");
    expect(row.email_verified).toBe(1);
    expect(row.additional_fields).toBe('{"x":1}');
  } finally {
    db.close();
  }
});
test("SQLite reference history converges across restarts with missing role, release identity and RTC timestamp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bun-history-")),
    url = "sqlite:" + join(dir, "data.db");
  let db = connectLocal(url);
  try {
    for (let i = 1; i <= 22; i++) {
      db.close();
      db = connectLocal(url);
      db.run("PRAGMA foreign_keys=ON");
      migrateHistory(db, i);
      if (i === 1)
        db.run(
          "INSERT INTO cloud_sync_cursors(user_id,cursor) VALUES('user',12)",
        );
      if (i === 12)
        db.exec(
          `INSERT INTO user(id,email) VALUES('user','fixture@example.test');ALTER TABLE user DROP COLUMN role`,
        );
      if (i === 16)
        db.run("DROP INDEX cloud_registry_generation_release_identity");
      if (i === 18)
        db.run(
          "ALTER TABLE cloud_remote_rtc_negotiations DROP COLUMN created_at",
        );
      expect(
        db.query("SELECT COUNT(*) n FROM cloud_sqlite_migrations").get(),
      ).toEqual({ n: i });
    }
    migrateHistory(db);
    expect(completeHistory(db)).toBe(true);
    expect(db.query("SELECT role,email FROM user").get()).toEqual({
      role: null,
      email: "fixture@example.test",
    });
    expect(
      db
        .query("SELECT cursor FROM cloud_sync_cursors WHERE user_id='user'")
        .get(),
    ).toEqual({ cursor: 12 });
    expect(
      db
        .query(
          "SELECT name FROM sqlite_schema WHERE name='cloud_registry_generation_release_identity'",
        )
        .get(),
    ).toBeTruthy();
    expect(
      db
        .query(
          "SELECT name FROM pragma_table_info('cloud_remote_rtc_negotiations') WHERE name='created_at'",
        )
        .get(),
    ).toBeTruthy();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    await expect(
      create(db, "http://127.0.0.1:3110", crypto.randomUUID()),
    ).rejects.toThrow("Unknown");
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
test("SQLite migration refuses data loss, ledger gaps and incomplete service readiness", async () => {
  const db = new Database(),
    app = new Database();
  try {
    migrateHistory(db, 14);
    db.run(
      "INSERT INTO cloud_publication_jobs(id,release_id,requested_by) VALUES('job','release','user')",
    );
    expect(() => migrateHistory(db)).toThrow("populated");
    expect(db.query("SELECT id FROM cloud_publication_jobs").get()).toEqual({
      id: "job",
    });
    expect(
      db.query("SELECT COUNT(*) n FROM cloud_sqlite_migrations").get(),
    ).toEqual({ n: 14 });
    db.run("DELETE FROM cloud_sqlite_migrations WHERE name='0002_workspace'");
    expect(() => migrateHistory(db)).toThrow("ledger");
    await create(app, "http://127.0.0.1:3110", crypto.randomUUID());
    expect(ready(app)).toBe(true);
    app.run(
      "DELETE FROM cloud_sqlite_migrations WHERE name='0022_notifications'",
    );
    expect(ready(app)).toBe(false);
  } finally {
    db.close();
    app.close();
  }
});
