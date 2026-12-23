import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { createDb } from "../src/db";
import { migrate } from "../src/db/migrate";

const DOC = {
  title: "Goal alert",
  behavior: { type: "alert", event: "follow", visibleMs: 3000 },
  template: "<template><div>GOAL</div></template>",
};

describe("overlays v3 + audit leftovers", () => {
  test("create/read/revise/submit/moderate/catalog/fork/prune/delete + export/revocation/aliases", async () => {
    const { client } = createDb(":memory:");
    await migrate(client);
    const app = createApp({ ready: async () => true, client });
    const signup = async (email: string) => {
      const r = await app.request("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: email }),
      });
      const j = (await r.json()) as any;
      return { token: j.token as string, id: j.user.id as string };
    };
    const owner = await signup("owner@example.test");
    const reviewer = await signup("rev@example.test");
    await client.execute({
      sql: "INSERT INTO cloud_account_roles(user_id,role) VALUES(?, 'moderator')",
      args: [reviewer.id],
    });
    const own = { authorization: `Bearer ${owner.token}` };
    const rev = { authorization: `Bearer ${reviewer.token}` };

    // Invalid behavior type refused.
    const bad = await app.request("/api/v3/overlays", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ document: { ...DOC, behavior: { type: "nope" } } }),
    });
    expect(bad.status).toBe(400);

    const created = await app.request("/api/v3/overlays", {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ document: DOC }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as any;

    const read = await app.request(`/api/v3/overlays/${id}`, { headers: own });
    expect(read.status).toBe(200);
    const readJ = (await read.json()) as any;
    expect(readJ.document).toEqual(DOC);
    expect(readJ.hasScript).toBe(false);
    expect(readJ.schemaVersion).toBe(2);

    const list = ((await (await app.request("/api/v3/overlays", { headers: own })).json()) as any);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].kind).toBe("follow");
    expect(list.items[0].name).toBe("Goal alert");

    const doc2 = { ...DOC, title: "Goal alert v2" };
    const revised = await app.request(`/api/v3/overlays/${id}/revisions`, {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ document: doc2, expectedRevision: 1 }),
    });
    expect(revised.status).toBe(201);
    expect(((await revised.json()) as any).revision).toBe(2);

    const revs = ((await (await app.request(`/api/v3/overlays/${id}/revisions`, { headers: own })).json()) as any);
    expect(revs.items).toHaveLength(2);
    expect(revs.currentRevision).toBe(2);

    const one = ((await (await app.request(`/api/v3/overlays/${id}/revisions/1`, { headers: own })).json()) as any);
    expect(one.document.title).toBe("Goal alert");
    expect(one.current).toBe(false);

    const sub = await app.request(`/api/v3/overlays/${id}/revisions/2/submit`, { method: "POST", headers: own });
    expect(sub.status).toBe(200);
    expect(((await sub.json()) as any).status).toBe("pending");

    const queue = ((await (await app.request("/api/v3/moderation/overlays", { headers: rev })).json()) as any);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0].document.title).toBe("Goal alert v2");

    const decide = await app.request(`/api/v3/moderation/overlays/${id}/versions/2/decision`, {
      method: "POST", headers: { ...rev, "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", reason: "looks fine" }),
    });
    expect(decide.status).toBe(204);

    const catalog = ((await (await app.request("/api/v3/catalog/overlays")).json()) as any);
    expect(catalog.items).toHaveLength(1);
    const pub = ((await (await app.request(`/api/v3/catalog/overlays/${id}`)).json()) as any);
    expect(pub.document.title).toBe("Goal alert v2");

    const fork = await app.request(`/api/v3/catalog/overlays/${id}/fork`, { method: "POST", headers: own });
    expect(fork.status).toBe(201);
    const forkId = ((await fork.json()) as any).id;
    expect((await app.request(`/api/v3/overlays/${forkId}`, { headers: own })).status).toBe(200);

    const prune = await app.request(`/api/v3/overlays/${id}/prune`, {
      method: "POST", headers: { ...own, "content-type": "application/json" },
      body: JSON.stringify({ keepRevisions: 1 }),
    });
    expect(prune.status).toBe(200);
    expect(((await prune.json()) as any).deletedRevisions).toBe(1);

    expect((await app.request(`/api/v3/overlays/${forkId}`, { method: "DELETE", headers: own })).status).toBe(200);
    expect((await app.request(`/api/v3/overlays/${forkId}`, { headers: own })).status).toBe(404);

    // Account export v1 + revocation 404 + publish guards + sync alias.
    const exp = ((await (await app.request("/api/v1/me/export", { headers: own })).json()) as any);
    expect(exp.schemaVersion).toBe(1);
    expect(exp.profile.email).toBe("owner@example.test");
    expect(Array.isArray(exp.sync.records)).toBe(true);

    const revocation = await app.request(`/api/v1/plugins/releases/${crypto.randomUUID()}/revocation`);
    expect(revocation.status).toBe(404);

    const publish = await app.request(`/api/v1/plugins/releases/${crypto.randomUUID()}/publish`, {
      method: "POST", headers: own,
    });
    expect(publish.status).toBe(403); // owner is not a reviewer

    const put = await app.request("/api/v1/sync/collections/plugin-selections/acme.gift", {
      method: "PUT",
      headers: { ...own, "content-type": "application/json", "if-none-match": "*" },
      body: JSON.stringify({ schemaVersion: 1, pluginId: "acme.gift", version: "1.0.0", enabled: true }),
    });
    expect(put.status).toBe(201);
    const nativeList = ((await (await app.request("/api/v1/native/sync/collections/plugin-selections", { headers: own })).json()) as any);
    expect(nativeList.records).toHaveLength(1);
  });
});
