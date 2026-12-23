import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

describe("overlay documents in backups", () => {
  test("create overlay, backup manifest carries media+assets+legacy, restore preserves ids", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const up = await app.request("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ov@example.test", password: "correct horse battery", name: "OV" }),
    });
    const token = ((await up.json()) as any).token as string;
    const auth = { authorization: `Bearer ${token}` };

    const overlay = { id: "goal-overlay", schemaVersion: 2, name: "Goal overlay", width: 1920, height: 1080 };
    const created = await app.request("/api/v2/library/documents", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ kind: "overlay", document: overlay }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as any;

    // Legacy selection so the manifest has a legacy section too.
    const sel = await app.request("/api/v1/native/sync/collections/plugin-selections/acme.gift", {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json", "if-none-match": "*" },
      body: JSON.stringify({ schemaVersion: 1, pluginId: "acme.gift", version: "1.0.0", enabled: true }),
    });
    expect(sel.status).toBe(201);

    // One media asset (tiny PNG header).
    const png = new Uint8Array(29);
    png.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    png.set([0, 0, 0, 13], 8);
    png.set(Buffer.from("IHDR"), 12);
    png.set([0, 0, 0, 3], 16);
    png.set([0, 0, 0, 2], 20);
    const assetRes = await app.request("/api/v3/assets?label=Logo", { method: "POST", headers: auth, body: png });
    expect(assetRes.status).toBe(201);
    const assetId = ((await assetRes.json()) as any).id;

    const manifestRes = await app.request("/api/v2/me/backup", { headers: auth });
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as any;
    expect(manifest.mediaLibrary.documents).toHaveLength(1);
    expect(manifest.mediaLibrary.documents[0].kind).toBe("overlay");
    expect(manifest.mediaLibrary.documents[0].version.document).toEqual(overlay);
    expect(manifest.assets.items).toHaveLength(1);
    expect(manifest.assets.items[0].id).toBe(assetId);
    expect(manifest.legacySync.records).toHaveLength(1);

    // Delete overlay + asset, then restore the whole manifest.
    const cur = ((await (await app.request(`/api/v2/library/documents/${id}`, { headers: auth })).json()) as any);
    expect((await app.request(`/api/v2/library/documents/${id}`, {
      method: "DELETE", headers: { ...auth, "if-match": `"${cur.revision}"` },
    })).status).toBe(204);
    expect((await app.request(`/api/v3/assets/${assetId}`, { method: "DELETE", headers: auth })).status).toBe(200);

    const restore = await app.request("/api/v2/me/restore", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ manifest, mode: "replace", dryRun: false }),
    });
    expect(restore.status).toBe(200);
    const summary = (await restore.json()) as any;
    expect(summary.mediaLibrary).toBe(1);
    expect(summary.assets).toBe(1);
    expect(summary.legacySync).toBe(1);

    const back = await app.request(`/api/v2/library/documents/${id}`, { headers: auth });
    expect(back.status).toBe(200);
    expect(((await back.json()) as any).document).toEqual(overlay);
    expect((await app.request(`/api/v3/assets/${assetId}`, { headers: auth })).status).toBe(200);
    const legacyList = ((await (await app.request("/api/v1/native/sync/collections/plugin-selections", { headers: auth })).json()) as any);
    expect(legacyList.records).toHaveLength(1);
  });
});
