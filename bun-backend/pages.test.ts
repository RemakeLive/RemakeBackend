import { pluginCatalog } from "./plugin-catalog";
import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Pages } from "./pages";
import { capabilities, encode, decode, metadataPath } from "./page-wire";
import { CatalogClient } from "./client";
import { create } from "./app";
const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function seed(db = new Database()) {
  dbs.push(db);
  db.exec(readFileSync("schema.sql", "utf8"));
  db.exec(
    "INSERT INTO cloud_registry_generations(id,generation,status) VALUES('gen',1,'active');INSERT INTO cloud_publishers(id,namespace,status) VALUES('pub','example','approved');INSERT INTO cloud_publisher_keys(id,publisher_id,status) VALUES('key','pub','approved')",
  );
  function add(id: string, version: string, target = "any") {
    const rid = crypto.randomUUID(),
      hash = "a".repeat(64);
    db.run(
      "INSERT INTO cloud_upload_sessions VALUES(?,'pub','author',?,10,?,?,'quarantined','',NULL,'')",
      [rid, rid, hash, rid],
    );
    db.run(
      "INSERT INTO cloud_plugin_releases(id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by,created_at,display_name,summary,categories,authors,engine,homepage,dependencies) VALUES(?,'pub',?,'key',?,?,?,'verified','author','','Demo','Summary','[\"chat\"]','[\"me\"]','engine','https://example.com','{}')",
      [rid, rid, id, version, target],
    );
    db.run(
      "INSERT INTO cloud_registry_generation_releases(generation,plugin_id,version,target,release_id,sha256,size) VALUES(1,?,?,?,?,?,10)",
      [id, version, target, rid, hash],
    );
    return rid;
  }
  const release = add("example.plugin", "1.0.0");
  return { db, release, add, repo: new Pages(db) };
}
test("cursor_roundtrips_with_its_filter_and_rejects_unbounded_or_unknown_fields", () => {
  const token = {
    kind: "summary" as const,
    generation: 9007199254740993n,
    q: "a.b",
    target: "any",
    last: "hotkeys",
  };
  expect(decode(encode(token))).toEqual(token);
  expect(() => decode("x".repeat(2049))).toThrow();
  expect(() =>
    decode(
      Buffer.from(
        '{"kind":"summary","generation":1,"q":null,"target":null,"last":"hotkeys","extra":true}',
      ).toString("base64url"),
    ),
  ).toThrow();
});
test("metadata_paths_use_canonical_dot_shard_and_preserve_safe_paths", () => {
  expect(metadataPath("5", "hotkeys")).toBe(
    "/api/v1/registry/generations/5/files/index/ho/tk/hotkeys.json",
  );
  expect(metadataPath("5", "ab..foo")).toBe(
    "/api/v1/registry/generations/5/files/index/ab..foo.json",
  );
  expect(() => metadataPath("5", "1bad")).toThrow("503");
});
test("sqlite_catalog_page_is_pinned_to_requested_generation", () => {
  const { repo } = seed();
  const page = pluginCatalog(repo.db, { generation: "1", q: "example" }) as any;
  expect(page.items.map((i: any) => i.id)).toEqual(["example.plugin"]);
  expect(page.items[0].versions).toHaveLength(1);
  expect(() => pluginCatalog(repo.db, { generation: "99" })).toThrow(
    "notFound",
  );
});
test("sqlite_catalog_pages_summaries_and_versions_are_generation_scoped", () => {
  const { repo } = seed();
  const page = repo.summaries({ q: "example", target: "linux" });
  expect(page.generation).toBe("1");
  expect(page.items.map((i: any) => i.id)).toEqual(["example.plugin"]);
  expect(repo.releases("1", ["example.plugin"], "linux")).toHaveLength(1);
  const versions = repo.versions("example.plugin", {});
  expect(versions.items).toHaveLength(1);
  expect(versions.items[0].version).toBe("1.0.0");
  expect(() => repo.versions("example.plugin", { generation: "99" })).toThrow(
    "notFound",
  );
});
test("sqlite_catalog_v3_plugins_filter_page_and_decode_metadata", () => {
  const { repo } = seed();
  expect(repo.resolve()).toBe("1");
  const ids = repo.ids("1", "", "demo", "linux", true, 10);
  expect(ids).toEqual(["example.plugin"]);
  const rows = repo.releases("1", ids, null, true);
  expect(rows).toHaveLength(1);
  expect(rows[0].categories).toEqual(["chat"]);
  expect(rows[0].authors).toEqual(["me"]);
  expect(rows[0].yanked).toBe(false);
});
function fixture(replies: unknown[]) {
  const requests: Request[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(
        new Request(req.url, { headers: new Headers(req.headers) }),
      );
      return Response.json(replies.shift());
    },
  });
  return {
    requests,
    client: new CatalogClient(server.url.origin),
    close: () => server.stop(true),
  };
}
test("bounded_catalog_pages_validate_cursors_and_keep_integer_precision", async () => {
  const generation = "9007199254740993",
    target = "linux",
    q = "acme",
    id = "acme.plugin";
  const token = encode({
    kind: "summary",
    generation: BigInt(generation),
    q,
    target,
    last: id,
  });
  const next = encode({
    kind: "versions",
    generation: BigInt(generation),
    target,
    id,
    version: "1.0.0",
    last_target: "any",
  });
  const summary = (id: string, nextCursor: string | null) => ({
    generation,
    items: [
      {
        id,
        metadataPath:
          "/api/v1/registry/generations/" +
          generation +
          "/files/index/ac/me/" +
          id +
          ".json",
        latestStableVersion: "1.0.0",
      },
    ],
    nextCursor,
  });
  const version = (version: string, nextCursor: string | null) => ({
    generation,
    id,
    metadataPath:
      "/api/v1/registry/generations/" +
      generation +
      "/files/index/ac/me/acme.plugin.json",
    items: [
      {
        version,
        target: "any",
        sha256: "a".repeat(64),
        size: "9007199254740995",
        yanked: false,
        keyRevoked: false,
        publisherApproved: true,
        advisory: null,
      },
    ],
    nextCursor,
  });
  const { client, requests, close } = fixture([
    capabilities,
    summary(id, token),
    summary("acme.second", null),
    version("1.0.0", next),
    version("1.0.1", null),
  ]);
  try {
    await client.capabilities();
    const first = await client.summaries({ q, target });
    expect(first.generation).toBe(generation);
    const cursor = first.nextCursor!;
    await expect(
      client.summaries({ q: "other", target, generation, cursor }),
    ).rejects.toThrow();
    expect(
      (await client.summaries({ q, target, generation, cursor })).items[0].id,
    ).toBe("acme.second");
    const v = await client.versions(id, { target, generation });
    expect(v.items[0].size).toBe("9007199254740995");
    await expect(
      client.versions("other", { target, generation, cursor: v.nextCursor! }),
    ).rejects.toThrow();
    expect(
      (await client.versions(id, { target, generation, cursor: v.nextCursor! }))
        .items[0].version,
    ).toBe("1.0.1");
    expect(requests).toHaveLength(5);
    expect(
      requests.every(
        (r) => !r.headers.has("authorization") && !r.headers.has("cookie"),
      ),
    ).toBe(true);
    expect(requests[2].url).toContain("generation=9007199254740993");
  } finally {
    await close();
  }
});
test("bounded_catalog_rejects_wrong_paths_extra_fields_and_oversized_bodies", async () => {
  const generation = "17",
    empty = { generation, items: [], nextCursor: null };
  const item = {
    id: "ab..foo",
    metadataPath: "/api/v1/registry/generations/17/files/index/ab..foo.json",
    latestStableVersion: null,
  };
  const { client, close } = fixture([
    {
      ...empty,
      items: [
        {
          ...item,
          metadataPath:
            "/api/v1/registry/generations/17/files/index/ab/../ab..foo.json",
        },
      ],
    },
    { ...empty, extra: 1 },
    { ...empty, generation: "017" },
    {
      ...empty,
      items: [
        { ...item, id: "hotkeys", metadataPath: metadataPath("17", "hotkeys") },
      ],
      nextCursor: encode({
        kind: "summary",
        generation: 18n,
        q: null,
        target: null,
        last: "hotkeys",
      }),
    },
    { ...empty, items: [item] },
    { ...empty, padding: "x".repeat(524288) },
  ]);
  try {
    for (let i = 0; i < 4; i++)
      await expect(client.summaries({ generation })).rejects.toThrow();
    expect((await client.summaries({ generation })).items).toEqual([item]);
    await expect(client.summaries({ generation })).rejects.toThrow("Oversized");
  } finally {
    await close();
  }
});
test("bounded HTTP catalog follows live status, ASCII order, target and response budget", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  try {
    const db = new Database();
    const app = await create(db, server.url.origin, crypto.randomUUID());
    server.reload({ fetch: (req) => app.fetch(req) });
    const client = new CatalogClient(server.url.origin);
    expect(await client.summaries()).toEqual({
      generation: null,
      items: [],
      nextCursor: null,
    });
    const { add, release } = seed(db),
      id = "example.plugin";
    const second = add(id, "1.0.10", "linux");
    const classic = new PublicCatalog(server.url.origin);
    expect((await classic.plugins({ generation: 1 })).items[0].id).toBe(id);
    expect(
      (await classic.plugin(id, { target: "linux" })).plugin
        .latestStableVersion,
    ).toBe("1.0.10");
    add(id, "1.0.2", "linux");
    expect((await client.versions(id, {})).items.map((r) => r.version)).toEqual(
      ["1.0.0", "1.0.10", "1.0.2"],
    );
    expect(
      (await client.summaries({ target: "windows" })).items[0]
        .latestStableVersion,
    ).toBe("1.0.0");
    expect(
      (await client.summaries({ target: "linux" })).items[0]
        .latestStableVersion,
    ).toBe("1.0.10");
    db.run("INSERT INTO cloud_release_yanks VALUES(?,'reviewer','reason','')", [
      second,
    ]);
    expect(
      (await client.summaries({ target: "linux" })).items[0]
        .latestStableVersion,
    ).toBe("1.0.2");
    db.run("UPDATE cloud_publisher_keys SET status='revoked'");
    expect((await client.summaries()).items[0].latestStableVersion).toBeNull();
    for (const rid of [release, second])
      db.run(
        "INSERT INTO cloud_release_advisories VALUES(?,'high',?,NULL,'actor','')",
        [rid, "x".repeat(300000)],
      );
    const page = await client.versions(id, {});
    expect(page.items).toHaveLength(1);
    expect(
      (await client.versions(id, { generation: "1", cursor: page.nextCursor! }))
        .items,
    ).toHaveLength(2);
    db.run("UPDATE cloud_release_advisories SET message=? WHERE release_id=?", [
      "x".repeat(524288),
      release,
    ]);
    await expect(client.versions(id, {})).rejects.toThrow("413");
  } finally {
    await server.stop(true);
  }
});
import { PublicCatalog } from "./client";
import semver from "semver";
import { digest } from "./wire";
import { canonical } from "./portable";
const example = (version = "1.0.0") => ({
  id: "acme.plugin",
  latestStableVersion: version,
  metadataPath:
    "/api/v1/registry/generations/17/files/index/ac/me/acme.plugin.json",
  versions: [
    {
      version,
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
const uid = (n: number) =>
  "00000000-0000-0000-0000-" + n.toString(16).padStart(12, "0");
const doc = (n: number) => ({
  id: uid(n),
  kind: "template",
  slug: "gift-rule",
  revision: 1,
  title: "Gift rule",
  sha256: "a".repeat(64),
  status: "published",
});
test("catalog_accepts_release_semver_up_to_backend_128_byte_limit", async () => {
  for (const n of [64, 128, 129]) {
    const version = "1.0.0+" + "a".repeat(n - 6);
    expect(version.length).toBe(n);
    expect(semver.valid(version)).not.toBeNull();
    const entry = example(version);
    const f = fixture([
      { generation: 17, items: [entry], nextCursor: null },
      { generation: 17, plugin: entry },
    ]);
    try {
      const c = new PublicCatalog(f.client.origin);
      for (const result of [
        await c.plugins({ q: "", generation: 17 }).catch(() => null),
        await c.plugin(entry.id, { generation: 17 }).catch(() => null),
      ])
        expect(!!result).toBe(n <= 128);
      expect(f.requests).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
});
test("filtered_catalog_rejects_generation_cursor_target_and_trust_path_drift", async () => {
  const page = { generation: 17, items: [example()], nextCursor: null };
  const bad = example();
  bad.versions[0].target = "aarch64-apple-darwin";
  const f = fixture([
    { ...page, generation: 16 },
    { ...page, items: [example(), example()] },
    { ...page, items: [], nextCursor: "acme.plugin" },
    {
      ...page,
      items: [
        { ...example(), metadataPath: "https://other.example/root.json" },
      ],
    },
    { ...page, items: [bad] },
    { ...page, items: [{ ...example(), latestStableVersion: "2.0.0" }] },
    { ...page, items: [], rootKeys: [] },
    { items: [{ ...doc(4), status: "draft" }], nextCursor: null },
  ]);
  try {
    const c = new PublicCatalog(f.client.origin);
    for (let i = 0; i < 7; i++)
      await expect(
        c.plugins({
          q: "",
          generation: 17,
          target: "x86_64-unknown-linux-gnu",
        }),
      ).rejects.toThrow();
    await expect(c.documents()).rejects.toThrow();
    expect(f.requests).toHaveLength(8);
  } finally {
    await f.close();
  }
});
test("filtered_public_catalog_uses_target_query_and_monotonic_pagination", async () => {
  const f = fixture([
    { generation: 17, items: [example()], nextCursor: null },
    { generation: 17, plugin: example() },
    {
      items: Array.from({ length: 50 }, (_, i) => doc(i + 21)),
      nextCursor: uid(70),
    },
    { items: [], nextCursor: null },
  ]);
  try {
    const c = new PublicCatalog(f.client.origin),
      target = "x86_64-unknown-linux-gnu",
      q = "gift & chat";
    await c.plugins({ q, generation: 17, target });
    await c.plugin("acme.plugin", { generation: 17, target });
    for (const n of [20, 70])
      await c.documents({ kind: "template", q, after: uid(n) });
    const urls = f.requests.map((r) => new URL(r.url));
    for (const i of [0, 1]) {
      expect(urls[i].pathname).toBe(
        "/api/v2/catalog/plugins" + (i ? "/acme.plugin" : ""),
      );
      expect(urls[i].searchParams.get("target")).toBe(target);
    }
    for (const i of [2, 3])
      expect(Object.fromEntries(urls[i].searchParams)).toEqual({
        q,
        kind: "template",
        after: uid(i === 2 ? 20 : 70),
      });
    expect(f.requests.every((r) => !r.headers.has("authorization"))).toBe(true);
  } finally {
    await f.close();
  }
});
test("catalog_is_anonymous_and_pins_all_paths_to_one_origin", async () => {
  const document = {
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
  const f = fixture([
    { untrustedUrl: "https://other.example" },
    { generation: 17, items: [], nextCursor: null },
    { generation: 17, plugin: example() },
    { items: [], nextCursor: null },
    { ...doc(1), revision: 2, document, sha256: digest(canonical(document)) },
  ]);
  try {
    const c = new PublicCatalog(f.client.origin);
    await c.capabilities();
    await c.plugins({ q: "rose & gift", after: "acme.plugin", generation: 17 });
    await c.plugin("acme.plugin", { generation: 17 });
    await c.documents({ kind: "template", after: uid(1) });
    await c.document(uid(1), 2);
    const urls = f.requests.map((r) => new URL(r.url));
    expect(urls[0].pathname).toBe("/api/v2/capabilities");
    expect(Object.fromEntries(urls[1].searchParams)).toEqual({
      q: "rose & gift",
      after: "acme.plugin",
      generation: "17",
    });
    expect(urls.slice(2).map((u) => u.pathname + u.search)).toEqual([
      "/api/v2/catalog/plugins/acme.plugin?generation=17",
      "/api/v2/catalog/documents?kind=template&after=" + uid(1),
      "/api/v2/catalog/documents/" + uid(1) + "/versions/2",
    ]);
    for (const r of f.requests) {
      expect(r.method).toBe("GET");
      expect(r.body).toBeNull();
      expect(r.headers.has("authorization") || r.headers.has("cookie")).toBe(
        false,
      );
    }
  } finally {
    await f.close();
  }
});
