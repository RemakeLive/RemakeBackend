import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const template = (id: string, title: string) => ({
  templateVersion: 1, id, title,
  actions: [{ name: "Notify", typeId: "core.notify", config: {} }],
  event: { name: "Gift", trigger: "tiktok.gift" },
});

describe("catalog v3 over published library documents", () => {
  test("list/search/paginate, get, resolve, owner library", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client, allowSeed: true });
    const seed = await app.request("/test/seed-users", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ count: 2, moderators: 2 }),
    });
    const users = ((await seed.json()) as any).users as { token: string }[];
    const [owner, other] = users as unknown as [{ token: string }, { token: string }];
    const auth = (t: string) => ({ authorization: `Bearer ${t}` });

    const ids: string[] = [];
    for (const [slug, title] of [["gift-rule", "Gift rule"], ["goal-rule", "Goal rule"]] as const) {
      const created = await app.request("/api/v2/library/documents", {
        method: "POST", headers: { ...auth(owner.token), "content-type": "application/json" },
        body: JSON.stringify({ kind: "template", document: template(slug, title) }),
      });
      const id = ((await created.json()) as any).id as string;
      ids.push(id);
      await app.request(`/api/v2/library/documents/${id}/versions/1/submit`, { method: "POST", headers: auth(owner.token) });
      await app.request(`/api/v2/moderation/documents/${id}/versions/1/decision`, {
        method: "POST", headers: { ...auth(other.token), "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", reason: "ok" }),
      });
    }

    const page1 = await app.request("/api/v3/catalog/items?kind=template&limit=1");
    expect(page1.status).toBe(200);
    const p1 = (await page1.json()) as any;
    expect(p1.items).toHaveLength(1);
    expect(p1.items[0].identity.kind).toBe("template");
    expect(p1.nextCursor).toBeTruthy();

    const page2 = await app.request(`/api/v3/catalog/items?kind=template&limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`);
    const p2 = (await page2.json()) as any;
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0].identity.id).not.toBe(p1.items[0].identity.id);
    expect(p2.nextCursor).toBeNull();

    const search = await app.request("/api/v3/catalog/items?kind=template&q=goal");
    const found = ((await search.json()) as any).items;
    expect(found).toHaveLength(1);
    expect(found[0].presentation.title).toBe("Goal rule");

    const one = await app.request(`/api/v3/catalog/items/template/${ids[0]}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as any).identity.id).toBe(ids[0]);

    const resolve = await app.request("/api/v3/catalog/items/resolve", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ kind: "template", id: ids[1] }, { kind: "plugin", id: "acme.missing" }] }),
    });
    const resolved = (await resolve.json()) as any;
    expect(resolved.apiVersion).toBe(3);
    expect(resolved.items).toHaveLength(1);
    expect(resolved.missing).toEqual([{ kind: "plugin", id: "acme.missing" }]);

    const mine = await app.request("/api/v3/library/items?kind=template", { headers: auth(owner.token) });
    expect(((await mine.json()) as any).items).toHaveLength(2);
    expect((await app.request("/api/v3/library/items")).status).toBe(401);
  });
});
