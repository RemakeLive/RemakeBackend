import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { client, PublicCatalog } from "./client";
import { planResponse } from "./discovery";
import { view } from "./store";
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
function fixture(...replies: unknown[]) {
  const requests: {
    method: string;
    path: string;
    headers: Headers;
    body: string;
  }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push({
        method: req.method,
        path: req.url.slice(server.url.origin.length),
        headers: req.headers,
        body: await req.text(),
      });
      const body = replies.shift();
      return body instanceof Response ? body : Response.json(body);
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "workspace-"));
  cleanup.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true });
  });
  return {
    requests,
    catalog: new PublicCatalog(server.url.origin),
    session: () => client(dir, server.url.origin, "local=fixture"),
  };
}
const sync = {
  basePath: "/api/v2/sync",
  schemaVersion: 2,
  collections: [
    "plugin-selections",
    "rule-templates",
    "profiles",
    "plugin-settings",
    "preferences",
  ],
  maxRecords: 1000,
  maxBytes: 8388608,
  maxDocumentBytes: 262144,
  conflictStatus: 409,
  expiredCursorStatus: 410,
  preconditionsRequired: true,
};
const capabilities = (extra = {}) => ({
  apiVersion: 2,
  instanceMode: "single",
  userConfigurableRegistries: false,
  sync: { ...sync, ...extra },
  catalog: { ignored: "extensible" },
});
test("workspace_capability_discovery_is_anonymous_and_checks_contract", async () => {
  const { catalog, requests } = fixture(
    capabilities(),
    capabilities({ preconditionsRequired: false }),
    capabilities({ collections: ["preferences", "preferences"] }),
    capabilities({ basePath: "https://wrong.invalid/api/v2/sync" }),
    { ...capabilities(), padding: "x".repeat(65536) },
    new Response(null, { status: 404 }),
  );
  expect(await catalog.workspaceCapabilities()).toMatchObject({
    maxRecords: 1000,
    maxDocumentBytes: 262144,
  });
  for (let i = 0; i < 4; i++)
    await expect(catalog.workspaceCapabilities()).rejects.toThrow();
  await expect(catalog.workspaceCapabilities()).rejects.toThrow("404");
  expect(requests).toHaveLength(6);
  for (const req of requests) {
    expect(req.method).toBe("GET");
    expect(req.path).toBe("/api/v2/capabilities");
    expect(req.headers.has("cookie")).toBe(false);
    expect(req.headers.has("authorization")).toBe(false);
    expect(req.body).toBe("");
  }
});
test("epoch_capability_is_optional_and_validates_fixed_contract", async () => {
  const base = {
    epochPath: "/api/v2/sync/write-epoch",
    barrierPath: "/api/v2/sync/write-barrier",
    header: "X-Workspace-Write-Epoch",
    staleStatus: 412,
  };
  const partial = {
    ...base,
    requireEpochPath: "/api/v2/sync/require-write-epoch",
  };
  const { catalog, requests } = fixture(
    capabilities(),
    ...[
      base,
      { ...partial, missingEpochStatus: 428 },
      partial,
      { ...base, barrierPath: "https://wrong.invalid/barrier" },
    ].map((writeEpochBarrier) => capabilities({ writeEpochBarrier })),
  );
  expect((await catalog.workspaceCapabilities()).writeEpochBarrier).toBe(false);
  expect(await catalog.workspaceCapabilities()).toMatchObject({
    writeEpochBarrier: true,
    writeEpochEnforcement: false,
  });
  expect(await catalog.workspaceCapabilities()).toMatchObject({
    writeEpochBarrier: true,
    writeEpochEnforcement: true,
  });
  for (let i = 0; i < 2; i++)
    await expect(catalog.workspaceCapabilities()).rejects.toThrow();
  for (const req of requests) {
    expect(req.headers.has("authorization")).toBe(false);
    expect(req.path).toBe("/api/v2/capabilities");
  }
});
test("plan_response_decodes_limits_and_usage", () => {
  const p = planResponse.parse({
    plan: "free",
    limits: {
      maxRecords: 1000,
      maxBytes: 8388608,
      maxChanges: 10000,
      maxChangeBytes: 16777216,
      maxAssets: 200,
      maxAssetsBytes: 33554432,
      maxOverlays: 50,
      maxRevisionsPerOverlay: 100,
      maxOverlayBytes: 16777216,
      maxBackups: 3,
      maxBackupBytes: 16777216,
    },
    usage: {
      records: 3,
      recordBytes: 120,
      assets: 1,
      assetBytes: 5,
      overlays: 0,
      overlayBytes: 0,
      backups: 2,
      backupBytes: 4096,
    },
  });
  expect(p.plan).toBe("free");
  expect(p.limits).toMatchObject({
    maxAssetsBytes: 33554432,
    maxBackups: 3,
    maxBackupBytes: 16777216,
  });
  expect(p.usage).toMatchObject({
    records: 3,
    assetBytes: 5,
    backups: 2,
    backupBytes: 4096,
  });
});
test("plan_view_never_exposes_admin_fields", () => {
  const db = new Database();
  try {
    db.exec(readFileSync("schema.sql", "utf8"));
    const raw = view(db, "unknown");
    expect(raw).toHaveProperty("usage");
    expect(raw).not.toHaveProperty("updatedAt");
    expect(raw).not.toHaveProperty("userId");
    const decoded = planResponse.parse(JSON.parse(JSON.stringify(raw)));
    expect(decoded.plan).toBe(raw.plan);
    expect(decoded.limits.maxRecords).toBe(raw.limits.maxRecords);
    expect(decoded.usage.records).toBe(raw.usage.records);
  } finally {
    db.close();
  }
});
const me = { id: "account-a" },
  c = "preferences",
  k = "desktop",
  dark = { schemaVersion: 1, theme: "dark" },
  light = { ...dark, theme: "light" };
const record = (revision: number, value: unknown) => ({
  collection: c,
  key: k,
  revision,
  value,
  deleted: value === null,
});
test("workspace_responses_reject_wrong_identity_body_and_regressing_revisions", async () => {
  const good = record(8, dark);
  for (const body of [
    { ...good, key: "other" },
    { ...good, collection: "profiles" },
    { ...good, authority: true },
    record(8, light),
    record(8, null),
    record(6, dark),
    record(0, dark),
  ]) {
    const f = fixture(me, body);
    await expect((await f.session()).write(c, k, dark, 7)).rejects.toThrow();
    expect(f.requests).toHaveLength(2);
  }
  for (const body of [record(6, null), record(8, dark)])
    await expect(
      (await fixture(me, body).session()).write(c, k, null, 7),
    ).rejects.toThrow();
  const session = await fixture(me, record(7, dark), record(7, null)).session();
  expect((await session.write(c, k, dark, 7)).revision).toBe(7);
  expect((await session.write(c, k, null, 7)).revision).toBe(7);
});
test("workspace_conditional_crud_keeps_v2_cursors_and_wire_preconditions", async () => {
  const deleted = record(9, null);
  const f = fixture(
    me,
    record(3, dark),
    record(3, dark),
    record(8, light),
    deleted,
    { schemaVersion: 2, cursor: 9, records: [deleted] },
    { changes: [deleted], cursor: 9, has_more: false },
  );
  const s = await f.session();
  expect((await s.write(c, k, dark, null)).revision).toBe(3);
  expect((await s.read(c, k))?.value).toEqual(dark);
  expect((await s.write(c, k, light, 3)).revision).toBe(8);
  expect((await s.write(c, k, null, 8)).deleted).toBe(true);
  expect((await s.snapshot()).cursor).toBe(9);
  expect((await s.feed(8)).cursor).toBe(9);
  const r = f.requests;
  expect(r[0].path).toBe("/api/v1/me");
  for (const req of r.slice(1, 5))
    expect(req.path).toBe("/api/v2/sync/collections/preferences/desktop");
  expect(r[1].method).toBe("PUT");
  expect(r[1].headers.get("if-none-match")).toBe("*");
  expect(r[1].headers.has("if-match")).toBe(false);
  expect(JSON.parse(r[1].body)).toEqual(dark);
  expect(r[2].method).toBe("GET");
  expect(r[3].headers.get("if-match")).toBe('"3"');
  expect(r[3].headers.has("if-none-match")).toBe(false);
  expect(JSON.parse(r[3].body)).toEqual(light);
  expect(r[4].method).toBe("DELETE");
  expect(r[4].headers.get("if-match")).toBe('"8"');
  expect(r[4].body).toBe("");
  expect(r[5].path).toBe("/api/v2/sync/export");
  expect(r[6].path).toBe("/api/v2/sync/changes?cursor=8");
});
test("workspace_head_and_key_pages_are_strict_and_keep_collection_identity", async () => {
  const collection = "plugin-selections",
    records = Array.from({ length: 50 }, (_, i) => {
      const key = "acme.plugin" + String(i).padStart(2, "0");
      return {
        collection,
        key,
        revision: i + 1,
        deleted: false,
        value: {
          schemaVersion: 1,
          pluginId: key,
          version: "1.0.0",
          enabled: true,
        },
      };
    });
  const f = fixture(
      me,
      { cursor: 123 },
      { records, nextAfter: "acme.plugin49" },
      { records: [], nextAfter: null },
    ),
    s = await f.session();
  expect(s.origin.startsWith("http://127.0.0.1:")).toBe(true);
  expect(s.accountId).toBe(me.id);
  expect(await s.head()).toBe(123);
  expect((await s.list(collection)).records).toHaveLength(50);
  await s.list(collection, "acme.plugin49");
  expect(f.requests.slice(1).map((r) => r.path)).toEqual([
    "/api/v2/sync/head",
    "/api/v2/sync/collections/plugin-selections",
    "/api/v2/sync/collections/plugin-selections?after=acme.plugin49",
  ]);
  for (const body of [{ cursor: -1 }, { cursor: 1, accountId: "other" }])
    await expect((await fixture(me, body).session()).head()).rejects.toThrow();
  const r = record(1, null);
  for (const body of [
    { records: [r], nextAfter: "desktop" },
    { records: [r, r], nextAfter: null },
    { records: [], nextAfter: null, cursor: 1 },
    { records: [] },
  ])
    await expect((await fixture(me, body).session()).list(c)).rejects.toThrow();
  await expect(
    (await fixture(me, { records: [r], nextAfter: null }).session()).list(
      "plugin-settings",
    ),
  ).rejects.toThrow();
});
test("variables_are_discovered_as_an_optional_collection_and_staged_through_the_normal_path", async () => {
  const { catalog } = fixture(
    capabilities(),
    capabilities({ optionalCollections: ["variables", "future-collection"] }),
  );
  expect((await catalog.workspaceCapabilities()).variables).toBe(false);
  expect((await catalog.workspaceCapabilities()).variables).toBe(true);
  const collection = "variables",
    key = "commandPort",
    value = { schemaVersion: 1, name: key, type: "number", value: 46665 },
    stored = { collection, key, value, revision: 4, deleted: false };
  const f = fixture(me, stored, { records: [stored], nextAfter: null }, stored),
    s = await f.session();
  expect((await s.write(collection, key, value, null)).value).toEqual(value);
  await s.list(collection);
  expect(await s.read(collection, key)).toEqual(stored);
  expect(f.requests[1]).toMatchObject({
    method: "PUT",
    path: "/api/v2/sync/collections/variables/commandPort",
  });
  const other = fixture(me),
    session = await other.session();
  for (const bad of [
    { name: "apiKey", type: "secret", value: "x" },
    { name: "other", type: "text", value: "x" },
    { name: "apiKey", type: "text", value: 1 },
  ])
    await expect(
      session.write(collection, "apiKey", { schemaVersion: 1, ...bad }, null),
    ).rejects.toThrow();
  expect(other.requests).toHaveLength(1);
});
