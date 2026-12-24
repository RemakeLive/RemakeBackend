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
