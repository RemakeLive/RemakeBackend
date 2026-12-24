import { test, expect } from "bun:test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validate,
  plugins,
  profiles,
  legacyRecord,
  Legacy,
  complete,
  allowed,
} from "./legacy";
import { connectLocal, unique } from "./local";
import { Workspace } from "./workspace";
import { create, ready } from "./app";
const plugin = {
  schemaVersion: 1,
  pluginId: "acme.plugin",
  version: "1.2.3",
  enabled: true,
};
const library = {
  schemaVersion: 1,
  origin: "ui",
  revision: "rev-1",
  snapshot: { flows: [{ id: "a", enabled: true }] },
  updatedAt: 1767225600,
};
const v2 = {
  schemaVersion: 2,
  origin: "ui",
  revision: "rev-2",
  snapshot: {
    format: "automation-library-sync/v2",
    hostId: "host",
    hostInstanceId: "instance",
    revision: "2",
    manifest: {
      activeProfile: "stage",
      profiles: [{ id: "stage", name: "Stage", description: "" }],
      templates: [],
    },
    profiles: {
      default: { actions: [], events: [] },
      stage: { actions: [], events: [{ id: "event-a", name: "A" }] },
    },
    templates: [],
  },
};
const check = (value: unknown) => validate(profiles, "library", value);
test("rejects_credentials_and_unreviewed_fields", () => {
  expect(validate(plugins, "acme.plugin", plugin)).toBe(true);
  expect(validate(plugins, "acme.plugin", { ...plugin, token: "secret" })).toBe(
    false,
  );
  expect(validate("profiles", "acme.plugin", plugin)).toBe(false);
  expect(validate(plugins, "other.plugin", plugin)).toBe(false);
  expect(validate(plugins, "acme.plugin", library)).toBe(false);
});
test("automation_profiles_accepts_valid_library_record", () => {
  const { updatedAt, ...bare } = library;
  for (const v of [library, { ...library, origin: "agent" }, bare])
    expect(check(v)).toBe(true);
});
test("automation_profiles_accepts_valid_v2_library_record", () => {
  expect(check(v2)).toBe(true);
});
test("automation_profiles_rejects_v2_duplicate_record_ownership", () => {
  const dup = structuredClone(v2);
  Object.assign(dup.snapshot.profiles.default, {
    events: [{ id: "event-a", name: "copy" }],
  });
  expect(check(dup)).toBe(false);
});
test("automation_profiles_rejects_mismatched_schema_and_snapshot_format", () => {
  expect(check({ ...v2, schemaVersion: 1 })).toBe(false);
  expect(check({ ...library, schemaVersion: 2 })).toBe(false);
});
test("automation_profiles_rejects_keys_other_than_library", () => {
  for (const key of [
    "",
    "Library",
    "library ",
    "library-x",
    "default",
    "acme.plugin",
    "a.b-c_123",
  ])
    expect(validate(profiles, key, library)).toBe(false);
});
test("automation_profiles_rejects_invalid_library_records", () => {
  const { snapshot, ...missing } = library;
  expect(check(missing)).toBe(false);
  for (const patch of [
    { schemaVersion: 2 },
    { schemaVersion: "1" },
    { origin: "cli" },
    { snapshot: [] },
    { revision: "" },
    { revision: "x".repeat(65) },
    { revision: 1 },
    { updatedAt: "1767225600" },
    { token: "secret" },
    { profile: { name: "default" } },
    { automations: { name: "default" } },
  ])
    expect(check({ ...library, ...patch })).toBe(false);
  expect(check(plugin)).toBe(false);
});
test("automation_profiles_rejects_value_over_one_mib", () => {
  const size = (n: number) =>
    check({ ...library, snapshot: { blob: "x".repeat(n) } });
  expect(size(1048576)).toBe(false);
  expect(size(1048576 - 1024)).toBe(true);
});
test("valid_record_accepts_both_allowed_collections", () => {
  const valid = (
    collection: string,
    key: string,
    value: unknown,
    revision = 1,
  ) =>
    legacyRecord.safeParse({
      collection,
      key,
      revision,
      deleted: value === null,
      value,
    }).success;
  expect(valid(plugins, "acme.plugin", plugin)).toBe(true);
  expect(valid(profiles, "library", library)).toBe(true);
  expect(valid(profiles, "library", null, 2)).toBe(true);
  expect(valid(profiles, "default", null)).toBe(false);
  expect(valid("secrets", "default", null)).toBe(false);
});
test("allowlist_rejects_unknown_collections", () => {
  expect(
    [plugins, profiles, "secrets", "profiles", "plugin-selections "].map(
      allowed,
    ),
  ).toEqual([true, true, false, false, false]);
});
test("retained_feed_page_rejects_missing_middle_and_tail_without_overflow", () => {
  const max = 9223372036854775807n;
  expect(complete(0n, 3n, [1n, 2n, 3n], false)).toBe(true);
  expect(complete(0n, 3n, [1n, 2n], true)).toBe(true);
  expect(complete(0n, 3n, [1n, 3n], false)).toBe(false);
  expect(complete(0n, 3n, [1n, 2n], false)).toBe(false);
  expect(complete(1n, 3n, [], false)).toBe(false);
  expect(complete(max, max, [], false)).toBe(true);
  expect(complete(max, max, [max], false)).toBe(false);
});
const key = "official.test",
  selection = { ...plugin, pluginId: key, version: "1.0.0" };
function repo() {
  const db = connectLocal("sqlite::memory:");
  db.exec(readFileSync("schema.sql", "utf8"));
  return new Legacy(db, "user");
}
test("sqlite_legacy_sync_mutates_lists_and_feeds_atomically", () => {
  const r = repo();
  expect(r.mutate(plugins, key, selection, null).created).toBe(true);
  expect(r.head()).toBe(1);
  expect(r.list(plugins, undefined, 50).records).toHaveLength(1);
  const page = r.changes(0, 50);
  expect(page.changes).toHaveLength(1);
  expect(page.cursor).toBe(1);
  const s = r.snapshot();
  expect(s.cursor).toBe(1);
  expect(s.records).toHaveLength(1);
  r.db.close();
});
test("sqlite_legacy_sync_rejects_v1_overwrite_of_v2_library", () => {
  const r = repo();
  const two = {
    schemaVersion: 2,
    origin: "ui",
    revision: "1",
    snapshot: {
      ...v2.snapshot,
      revision: "1",
      profiles: { default: { actions: [], events: [] } },
      manifest: { activeProfile: "default", profiles: [], templates: [] },
    },
  };
  const one = {
    schemaVersion: 1,
    origin: "agent",
    revision: "1",
    snapshot: {
      catalog: { packs: [], activeId: "default", templates: [] },
      definitions: { actions: [], events: [] },
    },
  };
  r.mutate(profiles, "library", two, null);
  expect(() => r.mutate(profiles, "library", one, 1n)).toThrow("conflict");
  expect(r.mutate(profiles, "library", two, 1n).created).toBe(false);
  r.db.close();
});
test("sqlite_legacy_sync_enforces_revision_preconditions", () => {
  const r = repo();
  r.mutate(plugins, key, selection, null);
  expect(() => r.mutate(plugins, key, null, 99n)).toThrow("conflict");
  expect(r.mutate(plugins, key, null, 1n).created).toBe(false);
  expect(r.head()).toBe(2);
  r.db.close();
});
const origin = "http://127.0.0.1:3328",
  secret = crypto.randomUUID();
test("sqlite_local_runner_is_idempotent_and_exposes_repositories", async () => {
  const db = connectLocal("sqlite::memory:");
  await create(db, origin, secret);
  await create(db, origin, secret);
  expect(new Legacy(db, "missing").head()).toBe(0);
  expect(new Workspace(db, "missing").state().cursor).toBe(0);
  expect(ready(db)).toBe(true);
  expect(
    db
      .query("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'cloud_*'")
      .get(),
  ).toEqual({ n: 92 });
  db.close();
});
test("sqlite_local_connects_file_urls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-"));
  const db = connectLocal("sqlite:" + join(dir, "file.db"));
  try {
    await create(db, origin, secret);
    expect(new Workspace(db, "file-user").state().cursor).toBe(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
test("memory_pool_reuses_shared_database_and_commits_transactions", () => {
  const db = connectLocal("sqlite::memory:");
  db.exec("CREATE TABLE items(id TEXT PRIMARY KEY,n INTEGER)");
  db.transaction(() =>
    db.run("INSERT INTO items VALUES(?1,?2)", ["a", 7]),
  ).immediate();
  expect(db.query("SELECT n FROM items WHERE id=?1").get("a")).toEqual({
    n: 7,
  });
  db.close();
});
test("sqlite_constraint_errors_keep_sqlx_database_classification", () => {
  const db = connectLocal("sqlite::memory:");
  db.exec("CREATE TABLE items(id TEXT PRIMARY KEY)");
  db.run("INSERT INTO items VALUES(?)", ["a"]);
  let error;
  try {
    db.run("INSERT INTO items VALUES(?)", ["a"]);
  } catch (e) {
    error = e;
  }
  expect(unique(error)).toBe(true);
  db.close();
});
