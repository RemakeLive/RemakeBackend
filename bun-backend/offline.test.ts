import { test, expect, afterAll } from "bun:test";
import * as fs from "node:fs";
import { resolve } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { connectLocal } from "./local";
import { create, ready } from "./app";
import { Volume, digest, lock, filename } from "./volume";
import { verify, kind, restore } from "./offline";
const base = resolve(fs.mkdtempSync("./drill-"));
afterAll(() => fs.rmSync(base, { recursive: true }));
function root() {
  return fs.mkdtempSync(base + "/vol-");
}
function key() {
  return "quarantine/" + randomUUID() + "/" + randomUUID();
}
test("immutable_content_is_bounded_verified_and_never_overwritten", async () => {
  const v = new Volume(root()),
    k = key(),
    bytes = Buffer.from("test artifact"),
    h = digest(bytes);
  try {
    await expect(v.put(k, 3, h, bytes)).rejects.toThrow();
    await expect(
      v.put(k, bytes.length, "0".repeat(64), bytes),
    ).rejects.toThrow();
    const ver = await v.put(k, bytes.length, h, bytes);
    expect(await v.put(k, bytes.length, h, bytes)).toBe(ver);
    const other = Buffer.from("other content");
    await expect(
      v.put(k, other.length, digest(other), other),
    ).rejects.toThrow();
    expect(v.download(k, ver)).toEqual(bytes);
    expect(v.capture(k, bytes.length)).toBe(ver);
    expect(() => v.capture(k, 1)).toThrow();
    fs.writeFileSync(v.object(k), "bad artifact!");
    expect(() => v.download(k, ver)).toThrow();
    expect(() => v.object("quarantine/../../etc/passwd")).toThrow();
  } finally {
    v.close();
  }
});
test("concurrent_different_uploads_cannot_replace_each_other", async () => {
  const v = new Volume(root()),
    k = key();
  try {
    const results = await Promise.allSettled(
      ["first", "other"].map((s) => v.put(k, 5, digest(s), Buffer.from(s))),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won.length).toBe(1);
    expect(digest(v.download(k, won[0].value))).toBe(won[0].value);
  } finally {
    v.close();
  }
});
test("backup_lock_excludes_open_stores_and_other_backups", () => {
  const dir = root(),
    v = new Volume(dir),
    second = new Volume(dir);
  expect(() => lock(dir)).toThrow();
  v.close();
  expect(() => lock(dir)).toThrow();
  second.close();
  const release = lock(dir);
  expect(() => new Volume(dir)).toThrow();
  expect(() => lock(dir)).toThrow();
  release();
  expect(() => new Volume(dir).close()).not.toThrow();
});
test("remote_libsql_is_rejected_instead_of_being_treated_as_postgres", () => {
  expect(() => kind("libsql://db-example-org.turso.io")).toThrow(
    "remote libsql",
  );
  expect(kind("sqlite:/tmp/cloud.db")).toBe("sqlite");
  expect(kind("postgres://localhost/cloud")).toBe("postgresql");
});
test("backup_verifier_rejects_corrupt_or_extra_objects", () => {
  const dir = root(),
    name = "object-" + "a".repeat(64),
    path = dir + "/objects/" + name;
  fs.mkdirSync(dir + "/objects", 0o700);
  fs.writeFileSync(dir + "/database.dump", "database");
  fs.writeFileSync(path, "object");
  fs.writeFileSync(
    dir + "/manifest.json",
    JSON.stringify({
      format: 1,
      databaseKind: "postgresql",
      createdUnix: 0,
      databaseSha256: digest("database"),
      objects: [{ name, size: 6, sha256: digest("object") }],
    }),
  );
  expect(verify(dir).objects.length).toBe(1);
  fs.writeFileSync(path, "tamper");
  expect(() => verify(dir)).toThrow();
  fs.writeFileSync(path, "object");
  fs.writeFileSync(dir + "/objects/unexpected", "x");
  expect(() => verify(dir)).toThrow();
});
test("sqlite_backup_verify_restore_round_trip_uses_database_bytes", async () => {
  const dir = root(),
    out = root(),
    url = "sqlite:" + base + "/source.db",
    dest = "sqlite:" + base + "/restored.db",
    db = connectLocal(url),
    snap = base + "/backup";
  await create(db, "http://127.0.0.1:3140", randomBytes(32).toString("hex"));
  expect(db.query("PRAGMA journal_mode").get()).toEqual({
    journal_mode: "wal",
  });
  const publisher = randomUUID(),
    k = "quarantine/test-object",
    h = digest("object");
  db.run(
    "INSERT INTO cloud_publishers(id,namespace,status,created_at) VALUES(?,'backup-test','approved','2026-01-01T00:00:00.000000Z')",
    [publisher],
  );
  db.run(
    "INSERT INTO cloud_upload_sessions(id,publisher_id,requested_by,idempotency_key,expected_size,expected_sha256,object_key,status,expires_at,version_id,created_at) VALUES(?,?,'owner','backup-test-key',6,?,?,'quarantined','2099-01-01T00:00:00.000000Z',?,'2026-01-01T00:00:00.000000Z')",
    [randomUUID(), publisher, h, k, h],
  );
  db.close();
  fs.writeFileSync(dir + "/" + filename(k), "object");
  const cli = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "offline.ts", ...args]).exitCode;
  expect(cli("backup-local", url, dir, snap)).toBe(0);
  expect(cli("verify-local-backup", snap)).toBe(0);
  const m = verify(snap);
  expect(m.databaseKind).toBe("sqlite");
  expect(m.objects.length).toBe(1);
  expect(() => restore("postgres://localhost/empty", out, snap)).toThrow(
    "database kind does not match",
  );
  fs.writeFileSync(
    snap + "/manifest.json",
    JSON.stringify({ ...m, databaseKind: undefined }),
  );
  expect(() => restore(dest, out, snap)).toThrow(
    "database kind does not match",
  );
  fs.writeFileSync(snap + "/manifest.json", JSON.stringify(m));
  expect(cli("restore-local", dest, out, snap)).toBe(0);
  expect(fs.readFileSync(out + "/" + filename(k), "utf8")).toBe("object");
  expect(() => restore(dest, out, snap)).toThrow("occupied");
  const restored = connectLocal(dest);
  expect(ready(restored)).toBe(true);
  expect(
    restored.query("SELECT count(*) n FROM cloud_sqlite_migrations").get(),
  ).toEqual({ n: 22 });
  expect(
    restored.query("select object_key from cloud_upload_sessions").get(),
  ).toEqual({ object_key: k });
  restored.close();
});
import { RestorePreview } from "./restore-preview";
test("sqlite_backup_restores_and_exports_atomically", () => {
  const preview = new RestorePreview();
  const data = {
    workspaceCursor: 7,
    workspaceRecords: [
      {
        collection: "workspace",
        key: "one",
        revision: 3,
        deleted: false,
        value: { value: 1 },
      },
    ],
    legacyRecords: [
      {
        collection: "plugin-selections",
        key: "selected",
        revision: 2,
        deleted: false,
        value: ["plugin"],
      },
    ],
    library: [
      {
        id: crypto.randomUUID(),
        kind: "automation",
        slug: "auto",
        revision: 2,
        versions: [
          {
            revision: 1,
            title: "v1",
            document: { n: 1 },
            sha256: "a".repeat(64),
            status: "published",
          },
          {
            revision: 2,
            title: "v2",
            document: { n: 2 },
            sha256: "b".repeat(64),
            status: "draft",
          },
        ],
      },
    ],
    media: [
      {
        id: crypto.randomUUID(),
        kind: "overlay",
        slug: "overlay",
        revision: 1,
        version: {
          revision: 1,
          title: "overlay",
          document: { elements: [] },
          sha256: "c".repeat(64),
          status: "published",
        },
      },
    ],
    assets: [
      {
        id: crypto.randomUUID(),
        sha256: "d".repeat(64),
        mime: "image/png",
        width: 1,
        height: 1,
        size: 3,
        content: Buffer.from("png"),
        label: "label",
      },
    ],
  };
  try {
    preview.apply("owner", true, data);
    const parts = preview.parts("owner", 100);
    expect(parts.legacyRecords).toHaveLength(1);
    expect(parts.mediaRows).toHaveLength(1);
    expect(parts.assets).toHaveLength(1);
    expect(parts.mediaRows[0].version.status).toBe("draft");
    expect(parts.cursor).toBe(7);
    expect(parts.workspaceRecords).toEqual(data.workspaceRecords);
    expect(parts.libraryRows.map((r) => r.version)).toEqual(
      data.library[0].versions,
    );
    expect(parts.assets[0].id).toBe(data.assets[0].id);
    expect(() =>
      preview.apply("other", true, { ...data, library: [], media: [] }),
    ).toThrow("Asset collision");
    expect(preview.parts("other", 100).cursor).toBe(0);
    expect(preview.parts("other", 100).workspaceRecords).toEqual([]);
    expect(preview.parts("owner", 100)).toEqual(parts);
  } finally {
    preview.close();
  }
});
