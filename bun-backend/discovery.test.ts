import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { client, PublicCatalog, request, blockers } from "./client";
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
import { digest } from "./wire";
import { canonical } from "./portable";
const uuid = (n: number) =>
  "00000000-0000-0000-0000-" + n.toString(16).padStart(12, "0");
const documentBody = {
  templateVersion: 1,
  id: "gift-rule",
  title: "Gift rule",
  actions: [
    {
      name: "Log",
      typeId: "core.log",
      enabled: false,
      config: { message: "Hello" },
    },
  ],
  event: {
    name: "Chat",
    enabled: false,
    trigger: "tiktok.chat",
    filters: [],
    cooldownMs: 0,
    cooldownScope: "global",
    runMode: "all",
  },
};
const metadata = (id = uuid(4), revision = 1, status = "draft") => ({
  id,
  revision,
  status,
  slug: "gift-rule",
  kind: "template",
  title: "Gift rule",
  sha256: "a".repeat(64),
});
const doc = (id = uuid(4), n = 1, status = "draft") => ({
  ...metadata(id, n, status),
  document: documentBody,
  sha256: digest(canonical(documentBody)),
});
test("deletion_blocker_pages_reject_invalid_roles_and_cursors", () => {
  const member = { publisherId: uuid(1), namespace: "example", role: "owner" };
  const page = {
    cloudRoles: ["admin"],
    memberships: [member],
    nextAfter: null,
  };
  expect<unknown>(blockers(page)).toEqual(page);
  for (const v of [
    { memberships: [member, member] },
    { nextAfter: uuid(1) },
    { cloudRoles: ["admin", "admin"] },
  ])
    expect(() => blockers({ ...page, ...v })).toThrow();
  expect(() => blockers({ ...page, cloudRoles: [] }, uuid(1))).toThrow();
});
test("workspace_snapshot_and_changes_validate_complete_identity_and_cursor_links", async () => {
  const row = record(3, dark);
  for (const body of [
    { schemaVersion: 1, cursor: 3, records: [] },
    { schemaVersion: 2, cursor: -1, records: [] },
    { schemaVersion: 2, cursor: 2, records: [row] },
    { schemaVersion: 2, cursor: 3, records: [row, row] },
    {
      schemaVersion: 2,
      cursor: 3,
      records: [],
      origin: "https://other.example",
    },
  ]) {
    const api = await fixture(me, body).session();
    await expect(api.snapshot()).rejects.toThrow();
  }
  for (const body of [
    { changes: [row], cursor: 2, has_more: false },
    { changes: [row, row], cursor: 3, has_more: false },
    { changes: [], cursor: 3, has_more: false },
    { changes: [], cursor: 2, has_more: true },
    { changes: [], cursor: 2, hasMore: false },
  ]) {
    const api = await fixture(me, body).session();
    await expect(api.feed(2)).rejects.toThrow();
  }
  const api = await fixture(me, {
    changes: [],
    cursor: 3,
    has_more: false,
  }).session();
  expect((await api.feed(3)).cursor).toBe(3);
});
test("v2_account_export_rejects_other_account_and_invalid_workspace", async () => {
  const good = {
    schemaVersion: 2,
    account: { profile: me },
    workspaceSync: { schemaVersion: 2, cursor: 0, records: [] },
    library: { items: [] },
  };
  for (const v of [
    { schemaVersion: 1 },
    { account: { profile: { id: "account-b" } } },
    { workspaceSync: { ...good.workspaceSync, records: [record(1, null)] } },
  ]) {
    const api = await fixture(me, { ...good, ...v }).session();
    await expect(api.exportV2()).rejects.toThrow();
  }
  const f = fixture(me, good);
  expect<unknown>(await (await f.session()).exportV2()).toEqual(good);
  expect(f.requests[1].path).toBe("/api/v2/me/export");
});
test("account_export_response_limit_allows_large_bounded_payloads", async () => {
  const body = { payload: "x".repeat(1024 * 1024) };
  const api = await fixture(me, body, body).session();
  expect(
    (await request(api.origin, "/api/v1/me/export", {})).payload.length,
  ).toBe(1024 * 1024);
  await expect(
    request(api.origin, "/api/v1/me/export", {}, "GET", undefined, 1024 * 1024),
  ).rejects.toThrow("Oversized");
});
test("v2_response_limit_checks_declared_and_streamed_bytes", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  let count = 0;
  const server = createServer((req, res) => {
    count++;
    if (count === 1) return res.end(JSON.stringify(me));
    if (count === 2) {
      res.writeHead(200, { "Content-Length": String(32 * 1024 * 1024 + 1) });
      res.write("{}");
      return;
    }
    res.writeHead(200, { "Transfer-Encoding": "chunked" });
    res.write('{"source":"');
    res.end("x".repeat(4096) + '"}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing listener");
  const dir = mkdtempSync(join(tmpdir(), "response-"));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true });
  });
  const api = await client(
    dir,
    "http://127.0.0.1:" + addr.port,
    "local=fixture",
  );
  await expect(api.snapshot()).rejects.toThrow("Oversized");
  await expect(
    request(api.origin, "/api/v2/sync/export", {}, "GET", undefined, 1024),
  ).rejects.toThrow("Oversized");
});
test("document_pages_and_reads_reject_malformed_metadata_identity_and_source", async () => {
  const id = uuid(4),
    item = metadata(id),
    page = { items: [], nextCursor: null };
  for (const body of [
    { ...page, items: [item, item] },
    { ...page, nextCursor: id },
    { items: [] },
    { ...page, authority: true },
  ]) {
    const api = await fixture(me, body).session();
    await expect(api.library.list({ kind: "template" })).rejects.toThrow();
  }
  const d = doc(id, 2),
    bad = structuredClone(d);
  Object.assign(bad.document.actions[0].config, {
    token: "literal-private-token",
  });
  for (const body of [
    doc(uuid(5), 2),
    { ...d, document: { ...documentBody, id: "another-rule" } },
    { ...d, trusted: true },
    bad,
    { ...d, sha256: "not-a-digest" },
    doc(id, 1),
  ]) {
    const api = await fixture(me, body).session();
    await expect(api.library.read(id, 2)).rejects.toThrow();
  }
  const row = metadata(id, 2);
  for (const body of [
    { ...page, items: [row, row] },
    { ...page, items: [metadata(uuid(5), 2)] },
    { ...page, nextCursor: 2 },
  ]) {
    const api = await fixture(me, body).session();
    await expect(api.library.versions(id, 1)).rejects.toThrow();
  }
});
test("library_documents_accept_fork_provenance_only_on_private_metadata", async () => {
  const id = uuid(77),
    forkOf = { documentId: uuid(78), revision: 2 },
    forked = { ...doc(id), forkOf };
  const f = fixture(
    me,
    forked,
    { items: [{ ...metadata(id), forkOf }], nextCursor: null },
    { ...forked, forkOf: { ...forkOf, parentId: "x" } },
    { ...forked, forkOf: { ...forkOf, revision: 0 } },
    doc(id),
    { ...doc(id, 1, "published"), forkOf },
  );
  const { library } = await f.session();
  expect<unknown>(await library.read(id)).toEqual(forked);
  expect((await library.list()).items[0].forkOf).toEqual(forkOf);
  for (let i = 0; i < 2; i++) await expect(library.read(id)).rejects.toThrow();
  expect<unknown>(await library.read(id)).toEqual(doc(id));
  await expect(f.catalog.document(id)).rejects.toThrow();
});
test("invalid_portable_input_never_dispatches_or_selects_an_external_origin", async () => {
  const f = fixture(me),
    api = await f.session();
  for (const [collection, key, value] of [
    ["other", k, dark],
    [c, "../desktop", dark],
    [c, k, { ...dark, registryUrl: "https://other.example" }],
    [
      "plugin-settings",
      "acme.plugin",
      {
        schemaVersion: 1,
        pluginId: "acme.plugin",
        settings: { token: "literal-secret" },
      },
    ],
  ] as const)
    await expect(api.write(collection, key, value, null)).rejects.toThrow(
      "Invalid edit",
    );
  await expect(api.feed(-1)).rejects.toThrow();
  await expect(api.write(c, k, null, 0)).rejects.toThrow();
  await expect(api.write(c, k, dark, 0)).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  for (const origin of [
    "http://example.test",
    "https://cloud.example/path",
    "https://user:password@cloud.example",
    "https://cloud.example/?next=https://other.example",
  ])
    expect(() => new PublicCatalog(origin)).toThrow();
});
test("added_methods_fail_closed_before_dispatch_and_require_real_no_content_success", async () => {
  const f = fixture(me, { ok: true }, { ok: true }, { ok: true }),
    api = await f.session(),
    lib = api.library,
    id = uuid(4);
  await expect(api.list("unknown")).rejects.toThrow();
  await expect(api.list("preferences", "../desktop")).rejects.toThrow();
  await expect(lib.list({ kind: "unknown" as "template" })).rejects.toThrow();
  await expect(lib.list({ q: "x".repeat(101) })).rejects.toThrow();
  await expect(lib.versions(id, -1)).rejects.toThrow();
  await expect(lib.read(id, 0)).rejects.toThrow();
  expect(() => lib.delete(id, 0)).toThrow();
  await expect(f.catalog.plugins({ after: "../native" })).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  for (const run of [
    () => lib.delete(id, 1),
    () => lib.submit(id, 1),
    () => lib.withdraw(id, 1, "Reviewed reason"),
  ])
    await expect(run()).rejects.toThrow("HTTP 200");
  expect(f.requests).toHaveLength(4);
});
const noContent = () => new Response(null, { status: 204 });
test("private_document_filters_versions_and_conditional_delete_follow_actual_routes", async () => {
  const id = uuid(4),
    published = metadata(id, 2, "published"),
    draft = metadata(id, 3);
  const f = fixture(
    me,
    { items: [draft], nextCursor: null },
    { items: [published, draft], nextCursor: null },
    doc(id, 2, "published"),
    noContent(),
  );
  const { library, origin } = await f.session();
  await library.list({ kind: "template", q: "gift & chat", after: uuid(3) });
  await library.versions(id, 1);
  await library.read(id, 2);
  await library.delete(id, 3);
  const url = new URL(f.requests[1].path, origin);
  expect(url.pathname).toBe("/api/v2/library/documents");
  expect(url.searchParams.get("q")).toBe("gift & chat");
  expect(f.requests[2].path).toBe(
    url.pathname + "/" + id + "/versions?after=1",
  );
  expect(f.requests[3].path).toBe(url.pathname + "/" + id + "/versions/2");
  expect(f.requests[4].headers.get("if-match")).toBe('"3"');
  expect(f.requests[4].method).toBe("DELETE");
});
test("private_library_mutations_use_native_session_and_strong_revision_headers", async () => {
  const id = uuid(3),
    created = { id, revision: 1, status: "draft" as const },
    base = "/api/v2/library/documents",
    path = base + "/" + id;
  const f = fixture(
    me,
    created,
    { items: [], nextCursor: null },
    doc(id),
    { ...created, revision: 2 },
    noContent(),
    noContent(),
    noContent(),
  );
  const { library } = await f.session();
  expect(await library.create("template", documentBody)).toEqual(created);
  await library.list({ after: id });
  await library.read(id);
  await library.update(id, "template", documentBody, 1);
  await library.submit(id, 1);
  await library.withdraw(id, 1, "Replace outdated guidance");
  await library.delete(id, 2);
  const r = f.requests;
  expect(r.slice(1).map((x) => [x.method, x.path])).toEqual([
    ["POST", base],
    ["GET", base + "?after=" + id],
    ["GET", path],
    ["PUT", path],
    ["POST", path + "/versions/1/submit"],
    ["POST", path + "/versions/1/withdraw"],
    ["DELETE", path],
  ]);
  expect(JSON.parse(r[1].body)).toEqual({
    kind: "template",
    document: documentBody,
  });
  expect(r[4].headers.get("if-match")).toBe('"1"');
  expect(JSON.parse(r[6].body)).toEqual({
    reason: "Replace outdated guidance",
  });
  expect(r[7].headers.get("if-match")).toBe('"2"');
  expect(r.every((x) => x.headers.has("cookie"))).toBe(true);
});
import { isAfter } from "./client";
import { keyOk } from "./portable";
test("epoch_responses_reject_malformed_or_ambiguous_wire_values", async () => {
  const f = fixture(
    me,
    { writeEpoch: 0 },
    { writeEpoch: "-1" },
    { writeEpoch: "00" },
    { writeEpoch: "9223372036854775808" },
    { writeEpoch: "0", other: true },
    { writeEpoch: "0", epochRequired: "false" },
    new Response(null, { status: 201 }),
    new Response(null, { status: 503 }),
    { writeEpoch: "0" },
  );
  const api = await f.session();
  for (let i = 0; i < 7; i++) await expect(api.epoch()).rejects.toThrow();
  await expect(api.barrier()).rejects.toThrow("HTTP 503");
  expect((await api.epoch()).writeEpoch).toBe("0");
});
test("epoch_barrier_and_fenced_writes_preserve_identity_and_decimal_contract", async () => {
  const max = "9223372036854775807";
  const f = fixture(
    me,
    { writeEpoch: max, epochRequired: true },
    { writeEpoch: "12" },
    record(1, dark),
    record(2, null),
    new Response(null, { status: 412 }),
    { writeEpoch: "13", epochRequired: true },
    { writeEpoch: "13", epochRequired: false },
  );
  const api = await f.session(),
    epoch = await api.epoch();
  expect(epoch).toEqual({
    writeEpoch: max,
    epochRequired: true,
    origin: api.origin,
    accountId: me.id,
  });
  const restored = JSON.parse(JSON.stringify(epoch));
  expect(restored).toEqual(epoch);
  const barrier = await api.barrier();
  expect(barrier.writeEpoch).toBe("12");
  expect(barrier.epochRequired).toBeUndefined();
  expect(isAfter(restored, barrier)).toBe(true);
  expect(isAfter(barrier, restored)).toBe(false);
  expect(isAfter(barrier, barrier)).toBe(false);
  expect((await api.write(c, k, dark, null, restored)).revision).toBe(1);
  expect((await api.write(c, k, null, 1, barrier)).revision).toBe(2);
  await expect(api.write(c, k, null, 2, barrier)).rejects.toThrow("HTTP 412");
  const enforced = await api.requireEpoch();
  expect(enforced.epochRequired).toBe(true);
  expect(isAfter(enforced, barrier)).toBe(true);
  await expect(api.requireEpoch()).rejects.toThrow("Protocol");
  const other = { ...epoch, accountId: "account-b" },
    foreign = { ...epoch, origin: "https://other.example" };
  expect(() => isAfter(barrier, other)).toThrow("WrongIdentity");
  await expect(api.write(c, k, dark, null, other)).rejects.toThrow(
    "WrongIdentity",
  );
  await expect(api.write(c, k, null, 1, foreign)).rejects.toThrow(
    "WrongIdentity",
  );
  const r = f.requests;
  expect(r).toHaveLength(8);
  expect(r[1]).toMatchObject({
    method: "GET",
    path: "/api/v2/sync/write-epoch",
  });
  expect(r[2]).toMatchObject({
    method: "POST",
    path: "/api/v2/sync/write-barrier",
  });
  expect(r[3].method).toBe("PUT");
  expect(r[3].headers.get("x-workspace-write-epoch")).toBe(max);
  expect(r[3].headers.get("if-none-match")).toBe("*");
  expect(r[4].method).toBe("DELETE");
  expect(r[4].headers.get("x-workspace-write-epoch")).toBe("12");
  expect(r[4].headers.get("if-match")).toBe('"1"');
  expect(r[6]).toMatchObject({
    method: "POST",
    path: "/api/v2/sync/require-write-epoch",
  });
});
test("catalog_uses_manifest_ids_and_v2_sync_supports_legacy_plugins", async () => {
  const generation = 17,
    base = "/api/v1/registry/generations/17/files/index/";
  const entry = (id: string, path: string) => ({
    id,
    latestStableVersion: "1.0.0",
    metadataPath: base + path,
    versions: [
      {
        version: "1.0.0",
        target: "any",
        sha256: "a".repeat(64),
        size: 100,
        yanked: false,
        keyRevoked: false,
        publisherApproved: true,
        advisory: null,
      },
    ],
  });
  const page = (...items: unknown[]) => ({
    items,
    generation,
    nextCursor: null,
  });
  for (const id of [
    "foo",
    "hotkeys",
    "textintel",
    "a..b",
    "ab..c",
    "a" + "b".repeat(127),
  ]) {
    const shard = id.padEnd(4, "_").slice(2, 4);
    const plugin = entry(
      id,
      (shard === ".." ? "" : id.slice(0, 2) + "/" + shard + "/") + id + ".json",
    );
    const f = fixture(page(plugin), { generation, plugin }, page());
    expect((await f.catalog.plugins({ generation })).items[0].id).toBe(id);
    expect((await f.catalog.plugin(id, { generation })).plugin.id).toBe(id);
    expect(
      (await f.catalog.plugins({ generation, after: id })).items,
    ).toHaveLength(0);
    expect(f.requests).toHaveLength(3);
  }
  expect(keyOk("plugin-selections", "hotkeys")).toBe(true);
  expect(keyOk("plugin-selections", "a..b")).toBe(true);
  await expect(
    fixture(page(entry("ab..c", "ab/../ab..c.json"))).catalog.plugins({
      generation,
    }),
  ).rejects.toThrow();
  for (const id of ["1foo", "A.foo", "a", "a" + "b".repeat(128)]) {
    const f = fixture(page(entry(id, "ac/me/acme.plugin.json")));
    await expect(f.catalog.plugin(id, { generation })).rejects.toThrow();
    await expect(
      f.catalog.plugins({ after: id, generation }),
    ).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    await expect(f.catalog.plugins({ generation })).rejects.toThrow();
  }
});
