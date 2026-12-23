import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const template = (title = "Gift rule") => ({
  templateVersion: 1,
  id: "gift-rule",
  title,
  actions: [{ name: "Notify", typeId: "core.notify", enabled: true, config: { message: "Thanks {{ event.user.nickname }}" } }],
  event: { name: "Gift", trigger: "tiktok.gift" },
});

async function setup() {
  const { client } = createDb(":memory:");
  await migrate(client);
  const app = createApp({ ready: async () => true, client, allowSeed: true });
  const seed = await app.request("/test/seed-users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 2, moderators: 2 }),
  });
  const { users } = (await seed.json()) as { users: { id: string; token: string }[] };
  return { app, users };
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const json = async (r: Response) => (await r.json()) as any;

describe("library revisions + catalog + backups (#487)", () => {
  test("create/update/versions/submit/approve/catalog/fork/backup-restore preserves id", async () => {
    const { app, users } = await setup();
    const [owner, other] = users as unknown as [{ token: string }, { token: string }];

    const created = await app.request("/api/v2/library/documents", {
      method: "POST",
      headers: { ...auth(owner.token), "content-type": "application/json" },
      body: JSON.stringify({ kind: "template", document: template() }),
    });
    expect(created.status).toBe(201);
    const { id } = await json(created);

    const got = await app.request(`/api/v2/library/documents/${id}`, { headers: auth(owner.token) });
    expect(got.status).toBe(200);
    expect((await json(got)).document.title).toBe("Gift rule");
    expect(got.headers.get("etag")).toBe('"1"');
    // Other account cannot see the draft.
    expect((await app.request(`/api/v2/library/documents/${id}`, { headers: auth(other.token) })).status).toBe(404);

    const updated = await app.request(`/api/v2/library/documents/${id}`, {
      method: "PUT",
      headers: { ...auth(owner.token), "content-type": "application/json", "if-match": '"1"' },
      body: JSON.stringify({ document: template("Gift rule v2") }),
    });
    expect(updated.status).toBe(200);
    expect((await json(updated)).revision).toBe(2);
    // Stale revision -> 409.
    expect((await app.request(`/api/v2/library/documents/${id}`, {
      method: "PUT",
      headers: { ...auth(owner.token), "content-type": "application/json", "if-match": '"1"' },
      body: JSON.stringify({ document: template("stale") }),
    })).status).toBe(409);

    const versions = await json(await app.request(`/api/v2/library/documents/${id}/versions`, { headers: auth(owner.token) }));
    expect(versions.items.map((v: any) => v.revision)).toEqual([1, 2]);

    expect((await app.request(`/api/v2/library/documents/${id}/versions/2/submit`, {
      method: "POST", headers: auth(owner.token),
    })).status).toBe(204);

    // Owner cannot approve own submission; the other moderator can.
    expect((await app.request(`/api/v2/moderation/documents/${id}/versions/2/decision`, {
      method: "POST",
      headers: { ...auth(owner.token), "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", reason: "self review" }),
    })).status).toBe(403);
    expect((await app.request(`/api/v2/moderation/documents/${id}/versions/2/decision`, {
      method: "POST",
      headers: { ...auth(other.token), "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", reason: "looks good" }),
    })).status).toBe(204);

    const catalog = await json(await app.request("/api/v2/catalog/documents"));
    expect(catalog.items.map((i: any) => i.id)).toContain(id);
    const published = await app.request(`/api/v2/catalog/documents/${id}`);
    expect(published.status).toBe(200);
    expect((await json(published)).title).toBe("Gift rule v2");

    const fork = await app.request(`/api/v2/catalog/documents/${id}/fork`, {
      method: "POST", headers: auth(other.token),
    });
    expect(fork.status).toBe(201);
    const forkBody = await json(fork);
    expect(forkBody.forkOf.documentId).toBe(id);
    expect(forkBody.id).not.toBe(id);

    // Named backup, delete the document, restore: same id comes back (#487).
    const backup = await app.request("/api/v2/me/backups", {
      method: "POST",
      headers: { ...auth(owner.token), "content-type": "application/json" },
      body: JSON.stringify({ name: "before-delete" }),
    });
    expect(backup.status).toBe(201);
    const backupMeta = await json(backup);
    expect(backupMeta.name).toBe("before-delete");

    const current = await json(await app.request(`/api/v2/library/documents/${id}`, { headers: auth(owner.token) }));
    expect((await app.request(`/api/v2/library/documents/${id}`, {
      method: "DELETE",
      headers: { ...auth(owner.token), "if-match": `"${current.revision}"` },
    })).status).toBe(204);
    expect((await app.request(`/api/v2/library/documents/${id}`, { headers: auth(owner.token) })).status).toBe(404);

    const summary = await app.request(`/api/v2/me/backups/${backupMeta.id}/restore`, {
      method: "POST",
      headers: { ...auth(owner.token), "content-type": "application/json" },
      body: JSON.stringify({ mode: "replace", dryRun: false }),
    });
    expect(summary.status).toBe(200);
    expect((await json(summary)).applied).toBe(true);

    const restored = await app.request(`/api/v2/library/documents/${id}`, { headers: auth(owner.token) });
    expect(restored.status).toBe(200);
    expect((await json(restored)).id).toBe(id);
  });
});
