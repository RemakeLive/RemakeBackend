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
  const page = repo.summaries({ generation: "1", q: "example" });
  expect(page.items.map((i) => i.id)).toEqual(["example.plugin"]);
  expect(
    repo.releases(
      "1",
      page.items.map((i) => i.id),
      null,
    ),
  ).toHaveLength(1);
  expect(() => repo.summaries({ generation: "99" })).toThrow("notFound");
});
test("sqlite_catalog_pages_summaries_and_versions_are_generation_scoped", () => {
  const { repo } = seed();
  const page = repo.summaries({ q: "example", target: "linux" });
  expect(page.generation).toBe("1");
  expect(page.items.map((i) => i.id)).toEqual(["example.plugin"]);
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
