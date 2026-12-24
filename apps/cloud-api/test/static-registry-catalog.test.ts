import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const pluginDocument = {
  id: "acme.gift",
  name: "Gift alerts",
  publisher: "acme",
  description: "Shows gift alerts.",
  categories: ["alerts"],
  tags: ["gift"],
  releases: [{
    version: "1.0.0",
    channel: "stable",
    yanked: false,
    runtime: "process",
    engines: { tiktools: ">=1.0.0" },
    permissions: [],
    capabilities: [],
    artifacts: [{
      target: "linux-x64-gnu",
      url: "packages/acme.gift/acme.gift-1.0.0-linux-x64-gnu.plugin",
      size: 1234,
      sha256: "a".repeat(64),
      keyId: "publisher-test",
    }],
  }],
};

async function appWithStaticGeneration() {
  const { client } = createDb(":memory:");
  await migrate(client);
  const app = createApp({ ready: async () => true, client, allowSeed: true });
  const files = {
    "config.json": JSON.stringify({ protocol: 1, name: "official", catalogPages: 1 }),
    "keys.json": JSON.stringify({ version: 1, keys: [{ keyId: "publisher-test", role: "publisher", revoked: false }] }),
    "catalog/page-1.json": JSON.stringify({
      page: 1,
      pages: 1,
      total: 1,
      entries: [{ id: "acme.gift", name: "Gift alerts", publisher: "acme", description: "Shows gift alerts.", categories: ["alerts"], tags: ["gift"], latest: "1.0.0" }],
    }),
    "index/ac/me/acme.gift.json": JSON.stringify(pluginDocument),
  };
  const seeded = await app.request("/test/seed-generation", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ generation: 1, files }),
  });
  expect(seeded.status).toBe(200);
  return app;
}

describe("static signed registry catalog projection", () => {
  test("serves bounded version status and v3 plugin items from one generation", async () => {
    const app = await appWithStaticGeneration();

    const versions = await app.request("/api/v2/catalog/plugins/acme.gift/version-pages?generation=1&target=linux-x64-gnu");
    expect(versions.status).toBe(200);
    const versionPage = (await versions.json()) as any;
    expect(versionPage).toEqual({
      generation: "1",
      id: "acme.gift",
      metadataPath: "/api/v1/registry/generations/1/files/index/ac/me/acme.gift.json",
      items: [{
        version: "1.0.0",
        target: "linux-x64-gnu",
        sha256: "a".repeat(64),
        size: "1234",
        yanked: false,
        keyRevoked: false,
        publisherApproved: true,
        advisory: null,
      }],
      nextCursor: null,
    });

    const summaries = await app.request("/api/v2/catalog/plugin-summaries?generation=1&target=linux-x64-gnu");
    expect(summaries.status).toBe(200);
    expect(((await summaries.json()) as any).items).toEqual([{
      id: "acme.gift",
      metadataPath: "/api/v1/registry/generations/1/files/index/ac/me/acme.gift.json",
      latestStableVersion: "1.0.0",
    }]);

    const page = await app.request("/api/v3/catalog/items?kind=plugin&target=linux-x64-gnu&q=gift");
    expect(page.status).toBe(200);
    const catalog = (await page.json()) as any;
    expect(catalog.dataState).toBe("ready");
    expect(catalog.generation).toBe(1);
    expect(catalog.items).toHaveLength(1);
    expect(catalog.items[0].identity).toEqual({ kind: "plugin", id: "acme.gift" });
    expect(catalog.items[0].presentation.title).toBe("Gift alerts");
    expect(catalog.items[0].releaseRef).toMatchObject({
      type: "pluginRelease",
      generation: 1,
      version: "1.0.0",
      target: "linux-x64-gnu",
      sha256: "a".repeat(64),
      size: 1234,
    });

    const item = await app.request("/api/v3/catalog/items/plugin/acme.gift?target=linux-x64-gnu");
    expect(item.status).toBe(200);
    expect(((await item.json()) as any).identity.id).toBe("acme.gift");

    const resolve = await app.request("/api/v3/catalog/items/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ kind: "plugin", id: "acme.gift" }] }),
    });
    expect(((await resolve.json()) as any).items).toHaveLength(1);

    const incompatible = await app.request("/api/v3/catalog/items?kind=plugin&target=windows-x64-msvc");
    expect(((await incompatible.json()) as any).items).toHaveLength(0);
  });
});

describe("bounded catalog contract details", () => {
  const seedFiles = (releases: unknown[], latest = "1.0.0") => ({
    "config.json": JSON.stringify({ protocol: 1, name: "official", catalogPages: 1 }),
    "keys.json": JSON.stringify({ version: 1, keys: [{ keyId: "publisher-test", role: "publisher", revoked: false }] }),
    "catalog/page-1.json": JSON.stringify({
      page: 1, pages: 1, total: 1,
      entries: [{ id: "acme.gift", name: "Gift alerts", publisher: "acme", description: "Shows gift alerts.", categories: [], tags: [], latest }],
    }),
    "index/ac/me/acme.gift.json": JSON.stringify({ ...pluginDocument, releases }),
  });
  const seed = async (app: any, files: Record<string, string>, generation = 1) => {
    const seeded = await app.request("/test/seed-generation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation, files }),
    });
    expect(seeded.status).toBe(200);
  };
  const artifact = { target: "any", url: "packages/x", size: 10, sha256: "a".repeat(64), keyId: "publisher-test" };
  const release = (version: string, extra: any = {}) => ({
    version, channel: "stable", yanked: false, runtime: "process", engines: {}, permissions: [], capabilities: [],
    artifacts: [{ ...artifact, ...(extra.artifacts?.[0] ?? {}) }], ...extra,
  });

  test("an empty registry answers the documented null-generation page rather than 400", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const res = await app.request("/api/v2/catalog/plugin-summaries");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ generation: null, items: [], nextCursor: null });
  });

  test("version rows order by ASCII even when locale ordering would differ", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    await seed(app, seedFiles([release("1.0.0-a"), release("1.0.0+a")], "1.0.0-a"));
    const res = await app.request("/api/v2/catalog/plugins/acme.gift/version-pages?generation=1");
    expect(res.status).toBe(200);
    const versions = ((await res.json()) as any).items.map((row: any) => row.version);
    // ASCII '+' (43) precedes '-' (45); localeCompare orders them the other
    // way in common locales, which the continuation predicates do not follow.
    expect(versions).toEqual(["1.0.0+a", "1.0.0-a"]);
  });

  test("post-publication yanks and revocations override the immutable generation", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    await seed(app, seedFiles([release("1.0.0")]));
    await client.execute({ sql: "INSERT INTO cloud_publishers VALUES('pub-1','acme','approved','now')", args: [] });
    await client.execute({
      sql: "INSERT INTO cloud_publisher_keys VALUES('key-row','pub-1','publisher-test','pk','fp','approved','user',NULL,'now')",
      args: [],
    });
    await client.execute({
      sql: "INSERT INTO cloud_releases(id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,yanked,yank_reason,advisory_severity,advisory_message,advisory_url,created_at) VALUES('rel-1','pub-1','upload-1','key-row','acme.gift','1.0.0','any','review_approved',1,'outdated','critical','security issue','https://example.com/advisory','now')",
      args: [],
    });
    const res = await app.request("/api/v2/catalog/plugins/acme.gift/version-pages?generation=1");
    const row = ((await res.json()) as any).items[0];
    expect(row.yanked).toBe(true);
    expect(row.publisherApproved).toBe(true);
    expect(row.advisory).toEqual({ severity: "critical", message: "security issue", url: "https://example.com/advisory" });
    await client.execute({ sql: "UPDATE cloud_publisher_keys SET status='revoked' WHERE id='key-row'", args: [] });
    const revoked = await app.request("/api/v2/catalog/plugins/acme.gift/version-pages?generation=1");
    const rowAfter = ((await revoked.json()) as any).items[0];
    expect(rowAfter.keyRevoked).toBe(true);
    expect(rowAfter.publisherApproved).toBe(false);
  });

  test("latest stable version derives from the requested target rather than the catalog latest", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const linuxOnly = release("2.0.0", { artifacts: [{ ...artifact, target: "linux-x64-gnu" }] });
    const everywhere = release("1.0.0");
    await seed(app, seedFiles([linuxOnly, everywhere], "2.0.0"));
    const res = await app.request("/api/v2/catalog/plugin-summaries?generation=1&target=windows-x64-msvc");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).items[0].latestStableVersion).toBe("1.0.0");
  });

  test("representative release selection follows semantic version precedence over build metadata", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    await seed(app, seedFiles([release("1.0.0+build99"), release("1.0.1")], "1.0.1"));
    const res = await app.request("/api/v3/catalog/items?kind=plugin");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).items[0].releaseRef.version).toBe("1.0.1");
  });

  test("version pages accumulate against the byte budget and reject oversized single rows", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const huge = release("1.0.0", {
      advisory: { severity: "critical", message: "x".repeat(600 * 1024), url: "https://example.com" },
    });
    await seed(app, seedFiles([huge]));
    const res = await app.request("/api/v2/catalog/plugins/acme.gift/version-pages?generation=1");
    expect(res.status).toBe(413);
  });
});
